import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  addMount,
  checkMounts,
  cleanCache,
  doctorMounts,
  formatBytes,
  hasExpectedProvenanceHeader,
  inspectCache,
  isPartialClone,
  linkRepo,
  pullMount,
  pushMount,
  readGitTreeSnapshot,
  readManifest,
  stampProvenanceHeader,
  stripProvenanceHeader,
} from "../src/index.js";

import { GRAFT_BIN as BIN } from "./_bin.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init"], dir);
  git(["config", "user.name", "Graft Eval"], dir);
  git(["config", "user.email", "eval@graft.dev"], dir);
  git(["checkout", "-B", branch], dir);
}

function writeFile(filePath: string, content: string | Buffer, opts?: fs.WriteFileOptions): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, opts);
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("dogfooding hardening: zero header churn, zero-worktree Git reads, sparse push, bare blobless cache, and cache CLI", () => {
  it("zero header churn: pullMount leaves untouched files completely unchanged on disk when unrelated upstream files advance", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-zero-churn-"));
    try {
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");
      initGitRepo(upstream);
      initGitRepo(consumer);

      for (let i = 0; i < 15; i++) {
        writeFile(path.join(upstream, `shared/ui/comp-${i}.ts`), `export const comp${i} = ${i};\n`);
      }
      writeFile(path.join(upstream, "shared/ui/run.sh"), "#!/usr/bin/env bash\necho ok\n", { mode: 0o644 });
      writeFile(path.join(upstream, "unrelated/other.ts"), "export const other = 1;\n");
      git(["add", "."], upstream);
      git(["commit", "-m", "initial"], upstream);

      addMount(consumer, {
        name: "ui",
        repo: "acme/monorepo",
        local: upstream,
        from: "shared/ui",
        to: "src/vendor/ui",
      });
      git(["add", "."], consumer);
      git(["commit", "-m", "add mount"], consumer);

      const initialCommit = readManifest(consumer).mounts.ui.commit!;
      const untouchedPath = path.join(consumer, "src/vendor/ui/comp-0.ts");
      const changedPath = path.join(consumer, "src/vendor/ui/comp-7.ts");
      const scriptPath = path.join(consumer, "src/vendor/ui/run.sh");

      // Backdate mtime on untouched file so any disk rewrite is immediately detectable
      const oldTime = new Date(Date.now() - 60_000);
      fs.utimesSync(untouchedPath, oldTime, oldTime);
      const beforeMtime = fs.statSync(untouchedPath).mtimeMs;
      const beforeUntouchedText = fs.readFileSync(untouchedPath, "utf8");
      assert.ok(beforeUntouchedText.includes(`@${initialCommit.slice(0, 10)}`));

      // Advance upstream: modify ONLY comp-7.ts + unrelated file + flip +x on run.sh
      writeFile(path.join(upstream, "shared/ui/comp-7.ts"), "export const comp7 = 777;\n");
      writeFile(path.join(upstream, "unrelated/other.ts"), "export const other = 2;\n");
      if (process.platform !== "win32") {
        fs.chmodSync(path.join(upstream, "shared/ui/run.sh"), 0o755);
      }
      git(["add", "."], upstream);
      git(["commit", "-m", "update comp-7 only"], upstream);
      const nextCommit = git(["rev-parse", "HEAD"], upstream);
      assert.notEqual(nextCommit, initialCommit);

      const [res] = pullMount(consumer, "ui");
      assert.equal(res.commit, nextCommit);
      assert.deepEqual(res.updated, ["comp-7.ts"]);

      // Manifest advances to nextCommit, while ONLY comp-7.ts + graft.json (+ run.sh mode on POSIX) changed in git!
      assert.equal(readManifest(consumer).mounts.ui.commit, nextCommit);
      assert.equal(fs.readFileSync(untouchedPath, "utf8"), beforeUntouchedText);
      assert.equal(fs.statSync(untouchedPath).mtimeMs, beforeMtime, "untouched file must not be rewritten on disk");
      assert.ok(fs.readFileSync(changedPath, "utf8").includes(`@${nextCommit.slice(0, 10)}`));

      const diffFiles = git(["diff", "--name-only"], consumer)
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      const expectedChanged =
        process.platform === "win32"
          ? ["graft.json", "src/vendor/ui/comp-7.ts"]
          : ["graft.json", "src/vendor/ui/comp-7.ts", "src/vendor/ui/run.sh"];
      assert.deepEqual(diffFiles, expectedChanged);

      if (process.platform !== "win32") {
        assert.ok((fs.statSync(scriptPath).mode & 0o111) !== 0, "executable mode bit updated without header rewrite");
        assert.ok(fs.readFileSync(scriptPath, "utf8").includes(`@${initialCommit.slice(0, 10)}`));
      }

      // Check status is cleanly in-sync
      const [st] = checkMounts(consumer);
      assert.equal(st.state, "in-sync");

      // If someone manually strips the header from an untouched file (content still identical), pull re-stamps it!
      writeFile(untouchedPath, "export const comp0 = 0;\n");
      pullMount(consumer, "ui");
      const restamped = fs.readFileSync(untouchedPath, "utf8");
      assert.ok(restamped.includes(`@graft-source acme/monorepo:shared/ui/comp-0.ts@${nextCommit.slice(0, 10)}`));

      // Unit checks for hasExpectedProvenanceHeader across all comment styles and prologues
      for (const [rel, body] of [
        ["a.ts", "'use client';\nexport const x = 1;\n"],
        ["b.sql", "SELECT 1;\n"],
        ["c.css", '@charset "UTF-8";\nbody { color: red; }\n'],
        ["d.py", "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nprint(1)\n"],
        ["e.md", "---\ntitle: Hi\n---\nHello\n"],
        ["f.mdx", "export const x = 1\n"],
        ["g.go", "//go:build linux\npackage main\n"],
      ]) {
        const meta = { repo: "acme/core", sourceRelPath: `src/${rel}`, commit: "abcdef1234567890" };
        const stamped = stampProvenanceHeader(body, rel, meta);
        assert.equal(hasExpectedProvenanceHeader(body, rel, meta), false, `unstamped ${rel} must return false`);
        assert.equal(hasExpectedProvenanceHeader(stamped, rel, meta), true, `stamped ${rel} must return true`);
        assert.equal(
          hasExpectedProvenanceHeader(stamped, rel, { repo: "other/repo", sourceRelPath: meta.sourceRelPath }),
          false,
          `mismatched repo on ${rel} must return false`,
        );
      }
      assert.equal(
        hasExpectedProvenanceHeader('{"a":1}\n', "data.json", { repo: "acme/core", sourceRelPath: "src/data.json" }),
        true,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("zero-worktree Git reads + sparse worktree push: never creates worktrees on reads, preserves main .git/config and untouched files on push", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-direct-git-"));
    try {
      const bare = path.join(root, "origin.git");
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      git(["clone", bare, upstream], root);
      git(["config", "user.name", "Graft Eval"], upstream);
      git(["config", "user.email", "eval@graft.dev"], upstream);
      git(["checkout", "-B", "main"], upstream);

      // Populate 150 unrelated files + .gitignore rules + shared/sdk + binary + symlink inside shared/sdk
      writeFile(path.join(upstream, ".gitignore"), "*.secret\n");
      writeFile(path.join(upstream, "shared/.gitignore"), "ignored-sub.ts\n");
      for (let i = 0; i < 150; i++) {
        writeFile(path.join(upstream, `unrelated/dir-${i % 10}/file-${i}.txt`), `unrelated payload ${i}\n`);
      }
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
      writeFile(path.join(upstream, "shared/sdk/index.ts"), "export const v = 1;\n");
      writeFile(path.join(upstream, "shared/sdk/icon.png"), pngBytes);
      writeFile(path.join(upstream, "shared/sdk/tool.sh"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
      if (process.platform !== "win32") {
        fs.symlinkSync("../unrelated/dir-0/file-0.txt", path.join(upstream, "shared/sdk/evil-link.ts"));
        fs.symlinkSync("shared/sdk", path.join(upstream, "symlink-mount"));
      }
      git(["add", "."], upstream);
      git(["commit", "-m", "initial monorepo"], upstream);
      git(["push", "-u", "origin", "main"], upstream);

      // Switch local upstream checkout onto a dirty feature branch (previously triggered full 11.5s worktree!)
      git(["checkout", "-b", "feat/unrelated-wip"], upstream);
      writeFile(path.join(upstream, "shared/sdk/index.ts"), "export const v = 999_WIP;\n");

      initGitRepo(consumer);
      addMount(consumer, {
        name: "sdk",
        repo: "acme/mono",
        local: upstream,
        from: "shared/sdk",
        to: "src/vendor/sdk",
      });

      // Verify leaf symlink was skipped, binary bytes preserved, WIP not leaked
      assert.equal(fs.existsSync(path.join(consumer, "src/vendor/sdk/evil-link.ts")), false);
      assert.deepEqual(fs.readFileSync(path.join(consumer, "src/vendor/sdk/icon.png")), pngBytes);
      assert.ok(fs.readFileSync(path.join(consumer, "src/vendor/sdk/index.ts"), "utf8").includes("v = 1"));
      if (process.platform !== "win32") {
        assert.ok((fs.statSync(path.join(consumer, "src/vendor/sdk/tool.sh")).mode & 0o111) !== 0);
      }

      // Verify Git tree symlink ancestor guard throws cleanly without creating a worktree
      if (process.platform !== "win32") {
        assert.throws(
          () => readGitTreeSnapshot(upstream, "refs/heads/main", "symlink-mount"),
          /Unsafe mount\.from.*symbolic link/i,
        );
      }

      // Verify checkMounts, doctorMounts, pullMount leave zero worktrees in upstream
      assert.equal(git(["worktree", "list", "--porcelain"], upstream).split("\n\n").filter(Boolean).length, 1);
      const [st] = checkMounts(consumer);
      assert.equal(st.state, "in-sync");
      assert.match(st.sourceNote || "", /feat\/unrelated-wip/);
      const doc = doctorMounts(consumer);
      assert.equal(doc.ok, true);
      assert.equal(git(["worktree", "list", "--porcelain"], upstream).split("\n\n").filter(Boolean).length, 1);

      // Snapshot main repo .git/config BEFORE sparse worktree push
      const cfgBefore = fs.readFileSync(path.join(upstream, ".git", "config"), "utf8");

      // Edit consumer file + add new file, then push via isolated sparse worktree to remote PR branch
      writeFile(path.join(consumer, "src/vendor/sdk/index.ts"), "export const v = 2;\n");
      writeFile(path.join(consumer, "src/vendor/sdk/extra.ts"), "export const extra = true;\n");

      const [pushRes] = pushMount(consumer, {
        mountName: "sdk",
        branch: "graft/sparse-fix",
        commitMessage: "fix(sdk): sparse push test",
        remote: true,
      });
      assert.equal(pushRes.isolatedWorktree, true);
      assert.equal(pushRes.remotePushed, true);

      // Verify main repo .git/config had ZERO sparse-checkout or repo-format mutation!
      const cfgAfter = fs.readFileSync(path.join(upstream, ".git", "config"), "utf8");
      assert.ok(cfgAfter.includes("repositoryformatversion = 0"));
      assert.ok(!cfgAfter.includes("sparseCheckout"));
      assert.ok(!cfgAfter.includes("worktreeConfig"));
      // Verify local upstream checkout is STILL on feat/unrelated-wip with its WIP untouched!
      assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], upstream), "feat/unrelated-wip");
      assert.ok(fs.readFileSync(path.join(upstream, "shared/sdk/index.ts"), "utf8").includes("999_WIP"));
      // Verify zero leftover worktrees
      assert.equal(git(["worktree", "list", "--porcelain"], upstream).split("\n\n").filter(Boolean).length, 1);

      // Verify the pushed commit on bare remote preserved ALL 150 unrelated files and ONLY changed shared/sdk/*
      const pushedDiff = git(["diff", "--name-status", "refs/heads/main", "refs/heads/graft/sparse-fix"], bare)
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      assert.deepEqual(pushedDiff, ["A\tshared/sdk/extra.ts", "M\tshared/sdk/index.ts"]);
      const pushedTreeCount = git(["ls-tree", "-r", "--name-only", "refs/heads/graft/sparse-fix", "--", "unrelated"], bare)
        .split(/\r?\n/)
        .filter(Boolean).length;
      assert.equal(pushedTreeCount, 150, "all 150 untouched unrelated files must remain in committed tree");

      // Verify ancestor .gitignore rules STILL block ignored files during sparse worktree push!
      writeFile(path.join(consumer, "src/vendor/sdk/ignored-sub.ts"), "export const bad = 1;\n");
      assert.throws(
        () =>
          pushMount(consumer, {
            mountName: "sdk",
            branch: "graft/should-fail-gitignore",
            commitMessage: "should fail",
            remote: true,
          }),
        /ignored by upstream \.gitignore/i,
      );
      const cfgAfterFail = fs.readFileSync(path.join(upstream, ".git", "config"), "utf8");
      assert.ok(!cfgAfterFail.includes("sparseCheckout"));
      assert.ok(!cfgAfterFail.includes("worktreeConfig"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bare blobless partial clone cache skips multi-MB unused blobs, supports offline status, push, 3-way merge, and auto-upgrades legacy caches", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-blobless-cache-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevFileRemote = process.env.GRAFT_ALLOW_FILE_REMOTE;
    const cacheDir = path.join(root, "cache");
    process.env.GRAFT_CACHE_DIR = cacheDir;
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

    try {
      const bare = path.join(root, "remote.git");
      const seed = path.join(root, "seed");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      // Enable Git partial-clone filter on the bare test remote (mirrors GitHub/GitLab/Bitbucket servers!)
      git(["config", "uploadpack.allowFilter", "true"], bare);
      git(["config", "uploadpack.allowAnySHA1InWant", "true"], bare);

      git(["clone", bare, seed], root);
      git(["config", "user.name", "Graft Eval"], seed);
      git(["config", "user.email", "eval@graft.dev"], seed);
      git(["checkout", "-B", "main"], seed);

      // Commit 4 MB of incompressible random data outside mount.from + tiny files inside mount.from
      const bigPayload = Buffer.alloc(4 * 1024 * 1024);
      for (let i = 0; i < bigPayload.length; i += 4) {
        bigPayload.writeUInt32LE(((i * 2654435761) >>> 0), i);
      }
      writeFile(path.join(seed, "huge-unused/assets.bin"), bigPayload);
      writeFile(
        path.join(seed, "packages/ui/src/btn.ts"),
        "export const a = 1;\n\nexport const mid1 = true;\nexport const mid2 = true;\n\nexport const b = 2;\n",
      );
      writeFile(path.join(seed, "packages/ui/src/theme.ts"), "export const theme = 'light';\n");
      git(["add", "."], seed);
      git(["commit", "-m", "initial with 4MB unused asset"], seed);
      git(["push", "-u", "origin", "main"], seed);

      const bareUrl = pathToFileURL(bare).href;
      initGitRepo(consumer);
      addMount(consumer, {
        name: "ui",
        repo: bareUrl,
        from: "packages/ui/src",
        to: "src/vendor/ui",
      });

      const cacheInfo = inspectCache();
      assert.equal(cacheInfo.repos.length, 1);
      const cachedRepo = cacheInfo.repos[0];
      assert.equal(cachedRepo.bare, true, "remote cache must be bare");
      assert.equal(cachedRepo.partial, true, "remote cache must use --filter=blob:none when server supports it");
      assert.ok(
        cachedRepo.bytes < 512 * 1024,
        `expected blobless cache < 512 KB (4 MB unused blob must not be downloaded), got ${formatBytes(cachedRepo.bytes)}`,
      );

      // Verify offline checkMounts works with ZERO network calls (temporarily move remote away!)
      const hiddenBare = path.join(root, "remote-offline.git");
      fs.renameSync(bare, hiddenBare);
      try {
        const [offlineStatus] = checkMounts(consumer, { fetchRemote: false });
        assert.equal(offlineStatus.state, "in-sync");
        assert.equal(offlineStatus.sourceAvailable, true);
      } finally {
        fs.renameSync(hiddenBare, bare);
      }

      // Test 3-way merge on bare blobless cache: upstream edits top line, consumer edits bottom line
      writeFile(
        path.join(seed, "packages/ui/src/btn.ts"),
        "export const a = 10;\n\nexport const mid1 = true;\nexport const mid2 = true;\n\nexport const b = 2;\n",
      );
      git(["add", "."], seed);
      git(["commit", "-m", "upstream edit line 1"], seed);
      git(["push", "origin", "main"], seed);

      const consumerBtn = path.join(consumer, "src/vendor/ui/btn.ts");
      fs.writeFileSync(consumerBtn, fs.readFileSync(consumerBtn, "utf8").replace("b = 2", "b = 20"));

      const [pullRes] = pullMount(consumer, "ui");
      assert.deepEqual(pullRes.conflicts, []);
      assert.deepEqual(pullRes.merged, ["btn.ts"]);
      const mergedText = fs.readFileSync(consumerBtn, "utf8");
      assert.ok(mergedText.includes("a = 10") && mergedText.includes("b = 20"));

      // Push merged fix upstream from bare blobless cache!
      const [pushRes] = pushMount(consumer, {
        mountName: "ui",
        branch: "graft/blobless-fix",
        commitMessage: "fix(ui): from blobless cache",
        remote: true,
      });
      assert.equal(pushRes.remotePushed, true);
      assert.ok(git(["show", "refs/heads/graft/blobless-fix:packages/ui/src/btn.ts"], bare).includes("b = 20"));
      // 4 MB blob must STILL not have been downloaded into cache!
      assert.ok(inspectCache().totalBytes < 1024 * 1024);

      // Test legacy non-bare full-checkout cache auto-upgrade!
      const legacyPath = cachedRepo.path;
      fs.rmSync(legacyPath, { recursive: true, force: true });
      git(["clone", "--branch", "main", bareUrl, legacyPath], root);
      assert.equal(fs.existsSync(path.join(legacyPath, ".git")), true);
      assert.equal(fs.existsSync(path.join(legacyPath, "huge-unused/assets.bin")), true);

      const legacyInfo = inspectCache();
      assert.equal(legacyInfo.legacyCount, 1);
      assert.ok(legacyInfo.totalBytes > 4 * 1024 * 1024);

      // Doctor warns non-fatally about legacy cache, and offline check still works
      const docLegacy = doctorMounts(consumer);
      assert.equal(docLegacy.ok, true);
      assert.equal(docLegacy.cache.legacyCount, 1);
      assert.ok(docLegacy.warnings.some((w) => w.includes("legacy full-checkout")));
      assert.equal(checkMounts(consumer, { fetchRemote: false })[0].sourceAvailable, true);

      // Running pullMount with fetchRemote: true atomically upgrades legacy cache to bare blobless!
      pullMount(consumer, "ui", { fetchRemote: true });
      const upgradedInfo = inspectCache();
      assert.equal(upgradedInfo.legacyCount, 0);
      assert.equal(upgradedInfo.repos[0].bare, true);
      assert.equal(upgradedInfo.repos[0].partial, true);
      assert.ok(
        upgradedInfo.totalBytes < 512 * 1024,
        `expected upgraded cache < 512 KB, got ${formatBytes(upgradedInfo.totalBytes)}`,
      );
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevFileRemote === undefined) delete process.env.GRAFT_ALLOW_FILE_REMOTE;
      else process.env.GRAFT_ALLOW_FILE_REMOTE = prevFileRemote;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("graft cache CLI + cleanCache + doctor report and clean repos/stale locks without touching active locks", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-cache-cli-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevFileRemote = process.env.GRAFT_ALLOW_FILE_REMOTE;
    const cacheDir = path.join(root, "cache");
    process.env.GRAFT_CACHE_DIR = cacheDir;
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

    try {
      const bareA = path.join(root, "repo-a.git");
      const bareB = path.join(root, "repo-b.git");
      for (const [b, fname] of [
        [bareA, "a.ts"],
        [bareB, "b.ts"],
      ]) {
        const s = `${b}-seed`;
        fs.mkdirSync(b, { recursive: true });
        git(["init", "--bare"], b);
        git(["clone", b, s], root);
        git(["config", "user.name", "T"], s);
        git(["config", "user.email", "t@t"], s);
        git(["checkout", "-B", "main"], s);
        writeFile(path.join(s, `src/${fname}`), `export const x = "${fname}";\n`);
        git(["add", "."], s);
        git(["commit", "-m", "init"], s);
        git(["push", "-u", "origin", "main"], s);
      }

      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);
      addMount(consumer, { name: "a", repo: pathToFileURL(bareA).href, from: "src", to: "vendor/a" });
      addMount(consumer, { name: "b", repo: pathToFileURL(bareB).href, from: "src", to: "vendor/b" });

      // Use an unassignable high odd PID (> Linux PID_MAX_LIMIT 4,194,304, > macOS PID_MAX 99,999,
      // and non-multiple-of-4 on Windows) so OS PID reuse cannot flake between subprocess spawns.
      const deadPid = 2_147_483_647;
      assert.throws(() => process.kill(deadPid, 0));

      // Inject 1 dead-PID stale lock + 1 live-PID active lock (backdated >120s to prove live PIDs are NEVER evicted!)
      const locksDir = path.join(cacheDir, "locks");
      fs.mkdirSync(locksDir, { recursive: true });
      const staleLock = path.join(locksDir, "workspace-deadbeef.lock");
      fs.mkdirSync(staleLock);
      writeFile(path.join(staleLock, "pid"), `${deadPid}:1000:dead\n`);
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(staleLock, past, past);

      const activeLock = path.join(locksDir, "workspace-liveproc.lock");
      fs.mkdirSync(activeLock);
      writeFile(path.join(activeLock, "pid"), `${process.pid}:${Date.now()}:live\n`);
      const oldLive = new Date(Date.now() - 300_000);
      fs.utimesSync(activeLock, oldLive, oldLive);

      // CLI `graft cache --json`
      const infoJson = JSON.parse(runCli(["cache", "--json"], consumer, { GRAFT_CACHE_DIR: cacheDir }));
      assert.equal(infoJson.repos.length, 2);
      assert.equal(infoJson.staleLocks.length, 1);
      assert.equal(infoJson.activeLocks.length, 1);

      // CLI `graft doctor --json` surfaces stale lock warning non-fatally
      const docJson = JSON.parse(runCli(["doctor", "--json"], consumer, { GRAFT_CACHE_DIR: cacheDir }));
      assert.equal(docJson.ok, true);
      assert.equal(docJson.cache.repoCount, 2);
      assert.equal(docJson.cache.staleLockCount, 1);
      assert.ok(docJson.warnings.some((w: string) => w.includes("stale cache lock")));

      // Targeted clean removes only repo A + stale lock, keeps repo B and active lock
      const targetKey = infoJson.repos[0].key;
      const partialClean = JSON.parse(
        runCli(["cache", "clean", targetKey, "--json"], consumer, { GRAFT_CACHE_DIR: cacheDir }),
      );
      assert.equal(partialClean.removedRepos.length, 1);
      assert.equal(partialClean.removedRepos[0].key, targetKey);
      assert.deepEqual(partialClean.removedLocks, ["workspace-deadbeef.lock"]);
      assert.equal(fs.existsSync(staleLock), false);
      assert.equal(fs.existsSync(activeLock), true, "active lock owned by live PID must never be deleted");
      assert.equal(inspectCache().repos.length, 1);

      // Full clean removes remaining repo
      const fullClean = cleanCache();
      assert.equal(fullClean.removedRepos.length, 1);
      assert.ok(fullClean.freedBytes > 0);
      assert.equal(inspectCache().repos.length, 0);

      // Uncached offline `graft status` displays `local-clean` (never contradictory `in-sync` + error `x`)
      // and suggests `graft link <repoSpec> <path>` while JSON keeps `state: "in-sync"` for CI!
      const offlineText = runCli(["status"], consumer, { GRAFT_CACHE_DIR: cacheDir, NO_COLOR: "1" });
      assert.match(offlineText, /local-clean/);
      assert.doesNotMatch(offlineText, /\bin-sync\b/);
      assert.ok(offlineText.includes(`graft link ${pathToFileURL(bareA).href} <path>`));
      const offlineJson = JSON.parse(runCli(["status", "--json"], consumer, { GRAFT_CACHE_DIR: cacheDir }));
      assert.equal(offlineJson[0].state, "in-sync");
      assert.equal(offlineJson[0].sourceAvailable, false);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevFileRemote === undefined) delete process.env.GRAFT_ALLOW_FILE_REMOTE;
      else process.env.GRAFT_ALLOW_FILE_REMOTE = prevFileRemote;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("perf eval: checkMounts and pullMount on a 1,000-file monorepo from another branch stay fast (< 1.5s) with zero header churn", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-perf-eval-"));
    try {
      const mono = path.join(root, "monorepo");
      const consumer = path.join(root, "consumer");
      initGitRepo(mono);
      initGitRepo(consumer);

      // Create 1,000 unrelated files across 20 packages + 20 files in shared/sdk
      for (let p = 0; p < 20; p++) {
        const dir = path.join(mono, `packages/pkg-${p}`);
        fs.mkdirSync(dir, { recursive: true });
        for (let f = 0; f < 50; f++) {
          fs.writeFileSync(path.join(dir, `mod-${f}.ts`), `export const v_${p}_${f} = "${"x".repeat(256)}";\n`);
        }
      }
      for (let i = 0; i < 20; i++) {
        writeFile(path.join(mono, `shared/sdk/f${i}.ts`), `export const f${i} = ${i};\n`);
      }
      git(["add", "."], mono);
      git(["commit", "-m", "initial 1000-file monorepo"], mono);

      // Link via machine link and switch monorepo to a feature branch
      linkRepo("acme/big-mono", mono);
      git(["checkout", "-b", "feat/other-work"], mono);

      addMount(consumer, {
        name: "sdk",
        repo: "acme/big-mono",
        ref: "main",
        from: "shared/sdk",
        to: "src/vendor/sdk",
      });

      const perfBudgetMs = process.platform === "win32" ? 4000 : 1500;
      const t0 = performance.now();
      const [st] = checkMounts(consumer);
      const statusMs = performance.now() - t0;
      assert.equal(st.state, "in-sync");
      assert.ok(statusMs < perfBudgetMs, `expected checkMounts on 1,000-file monorepo < ${perfBudgetMs}ms, took ${Math.round(statusMs)}ms`);

      // Update 1 file on main, switch back to feat/other-work, and time pullMount
      git(["checkout", "main"], mono);
      writeFile(path.join(mono, "shared/sdk/f3.ts"), "export const f3 = 300;\n");
      git(["add", "shared/sdk/f3.ts"], mono);
      git(["commit", "-m", "update f3"], mono);
      git(["checkout", "feat/other-work"], mono);

      const untouched = path.join(consumer, "src/vendor/sdk/f0.ts");
      const past = new Date(Date.now() - 30_000);
      fs.utimesSync(untouched, past, past);
      const mtimeBefore = fs.statSync(untouched).mtimeMs;

      const t1 = performance.now();
      const [pullRes] = pullMount(consumer, "sdk");
      const pullMs = performance.now() - t1;
      assert.deepEqual(pullRes.updated, ["f3.ts"]);
      assert.equal(fs.statSync(untouched).mtimeMs, mtimeBefore);
      assert.ok(pullMs < perfBudgetMs, `expected pullMount on 1,000-file monorepo < ${perfBudgetMs}ms, took ${Math.round(pullMs)}ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("adversarial regressions: header smuggling, prologue/hint repair, [id] bracket paths, symlink FsSource, unborn cache recovery, and CLI args", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-adv-dogfood-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevFileRemote = process.env.GRAFT_ALLOW_FILE_REMOTE;
    const cacheDir = path.join(root, "cache");
    process.env.GRAFT_CACHE_DIR = cacheDir;
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

    try {
      // 1. P0-3: Header-line payload smuggling in CSS/HTML/MDX must NOT be stripped or accepted
      const smuggledCss = "/* @graft-source acme/repo:src/a.css@deadbeef00*/body{display:none}/* */\n.ok{}\n";
      const smuggledHtml = "<!-- @graft-source acme/repo:src/a.html@deadbeef00--><script>evil()</script><!-- -->\n<p>hi</p>\n";
      const smuggledMdx = "{/* @graft-source acme/repo:src/a.mdx@deadbeef00*/}{evil()}{/* */}\n# Hi\n";
      assert.equal(stripProvenanceHeader(smuggledCss, "a.css"), smuggledCss);
      assert.equal(stripProvenanceHeader(smuggledHtml, "a.html"), smuggledHtml);
      assert.equal(stripProvenanceHeader(smuggledMdx, "a.mdx"), smuggledMdx);
      assert.equal(hasExpectedProvenanceHeader(smuggledCss, "a.css", { repo: "acme/repo", sourceRelPath: "src/a.css" }), false);
      assert.equal(hasExpectedProvenanceHeader(smuggledHtml, "a.html", { repo: "acme/repo", sourceRelPath: "src/a.html" }), false);
      assert.equal(hasExpectedProvenanceHeader(smuggledMdx, "a.mdx", { repo: "acme/repo", sourceRelPath: "src/a.mdx" }), false);

      // 2. P1-7: Mispositioned header above 'use client' and corrupted hint line must return false
      const mispositioned = "// @graft-source acme/repo:src/btn.tsx@deadbeef00\n// Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.\n'use client';\nexport const B = 1;\n";
      assert.equal(hasExpectedProvenanceHeader(mispositioned, "btn.tsx", { repo: "acme/repo", sourceRelPath: "src/btn.tsx" }), false);
      const missingHint = "// @graft-source acme/repo:src/a.ts@deadbeef00\nexport const a = 1;\n";
      assert.equal(hasExpectedProvenanceHeader(missingHint, "a.ts", { repo: "acme/repo", sourceRelPath: "src/a.ts" }), false);

      // 3. P1-1: Bracketed Next.js/Expo/SvelteKit paths (`app/[id]`, `[...slug]/page.tsx`) via sparse worktree push!
      const bare = path.join(root, "brackets.git");
      const up = path.join(root, "brackets-up");
      const consumer = path.join(root, "brackets-consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      git(["clone", bare, up], root);
      git(["config", "user.name", "T"], up);
      git(["config", "user.email", "t@t"], up);
      git(["checkout", "-B", "main"], up);
      writeFile(path.join(up, "app/[id]/[...slug]/page.tsx"), "'use client';\nexport default function Page() { return 1; }\n");
      writeFile(path.join(up, "app/[id]/empty.ts"), "");
      writeFile(path.join(up, "other/keep.ts"), "export const keep = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init brackets"], up);
      git(["push", "-u", "origin", "main"], up);

      // P1-8: readGitTreeSnapshot blocks path traversal and `.git`
      assert.throws(() => readGitTreeSnapshot(up, "main", "../outside"), /Unsafe|Invalid/i);
      assert.throws(() => readGitTreeSnapshot(up, "main", ".git/hooks"), /Unsafe/i);

      initGitRepo(consumer);
      addMount(consumer, {
        name: "routes",
        repo: pathToFileURL(bare).href,
        from: "app/[id]",
        to: "src/vendor/routes",
      });

      // P1-7 empty file stray header cleanup
      writeFile(path.join(consumer, "src/vendor/routes/empty.ts"), "// @graft-source x:y@deadbeef00\n");
      pullMount(consumer, "routes");
      assert.equal(fs.readFileSync(path.join(consumer, "src/vendor/routes/empty.ts"), "utf8"), "");

      // Edit bracketed route file and push via sparse worktree!
      const pagePath = path.join(consumer, "src/vendor/routes/[...slug]/page.tsx");
      fs.writeFileSync(pagePath, fs.readFileSync(pagePath, "utf8").replace("return 1", "return 2"));
      const [pushBracket] = pushMount(consumer, {
        mountName: "routes",
        branch: "graft/fix-brackets",
        commitMessage: "fix: bracket path",
        remote: true,
      });
      assert.equal(pushBracket.remotePushed, true);
      assert.ok(git(["show", "refs/heads/graft/fix-brackets:app/[id]/[...slug]/page.tsx"], bare).includes("return 2"));
      assert.ok(git(["ls-tree", "-r", "--name-only", "refs/heads/graft/fix-brackets"], bare).includes("other/keep.ts"));

      // 4. P1-3: Unborn/corrupted cache dir (simulating SIGKILL after `git init --bare`) auto-recovers on pull!
      const cached = inspectCache().repos[0];
      fs.rmSync(cached.path, { recursive: true, force: true });
      fs.mkdirSync(cached.path, { recursive: true });
      git(["init", "--bare"], cached.path); // unborn, no origin, no HEAD commit!
      const [recovered] = pullMount(consumer, "routes", { fetchRemote: true });
      assert.ok(recovered.commit && recovered.commit.length === 40);

      // 5. P0-2: Symlink subdirectory inside linked local upstream cannot be read by createFsSource during push
      if (process.platform !== "win32") {
        const secretDir = path.join(root, "outside-secrets");
        writeFile(path.join(secretDir, "token.txt"), "TOP_SECRET_VALUE\n");
        const localUp = path.join(root, "local-up");
        const localCons = path.join(root, "local-cons");
        initGitRepo(localUp);
        initGitRepo(localCons);
        writeFile(path.join(localUp, "pkg/a.ts"), "export const a = 1;\n");
        git(["add", "."], localUp);
        git(["commit", "-m", "init"], localUp);
        addMount(localCons, { name: "pkg", repo: "acme/local-up", local: localUp, from: "pkg", to: "vendor/pkg" });
        // Commit symlink inside upstream pkg/ pointing outside repo so localUp is clean on main (enters createFsSource!)
        fs.symlinkSync(secretDir, path.join(localUp, "pkg/sub"));
        git(["add", "pkg/sub"], localUp);
        git(["commit", "-m", "add symlink subdir"], localUp);
        // Consumer tries to push vendor/pkg/sub/token.txt with DIFFERENT content (if FsSource followed symlink,
        // findStaleUpstreamFiles would read outside-secrets/token.txt and report stale instead of blocking symlink!)
        writeFile(path.join(localCons, "vendor/pkg/sub/token.txt"), "different\n");
        assert.throws(
          () => pushMount(localCons, { mountName: "pkg" }),
          /symbolic link/i,
        );
      }

      // 6. P0 dogfooding: `.gitignore`'d build artifacts inside linked local upstream (Swift `.build/`, Rust `target/`, etc.)
      // must NEVER appear in `checkMounts` or be copied by `pullMount` (both default AND `--from-local`!).
      {
        const swiftUp = path.join(root, "swift-up");
        const swiftCons = path.join(root, "swift-cons");
        initGitRepo(swiftUp);
        initGitRepo(swiftCons);
        writeFile(path.join(swiftUp, ".gitignore"), ".build/\ntarget/\n*.local.secret\n");
        writeFile(path.join(swiftUp, "swift/SDK/SDK.swift"), "public let v = 1\n");
        git(["add", "."], swiftUp);
        git(["commit", "-m", "init swift sdk"], swiftUp);
        // Create ignored build artifacts inside mount.from on disk (upstream stays clean on `main`!)
        writeFile(path.join(swiftUp, "swift/SDK/.build/debug/cache.db"), "huge-cache\n");
        writeFile(path.join(swiftUp, "swift/SDK/target/release/bin"), "binary-artifact\n");
        writeFile(path.join(swiftUp, "swift/SDK/dev.local.secret"), "SECRET=123\n");

        addMount(swiftCons, {
          name: "sdk",
          repo: "acme/swift-sdk",
          local: swiftUp,
          from: "swift/SDK",
          to: "Sources/SDK",
        });
        assert.equal(fs.existsSync(path.join(swiftCons, "Sources/SDK/.build/debug/cache.db")), false);
        assert.equal(fs.existsSync(path.join(swiftCons, "Sources/SDK/target/release/bin")), false);
        assert.equal(fs.existsSync(path.join(swiftCons, "Sources/SDK/dev.local.secret")), false);
        assert.equal(checkMounts(swiftCons)[0].state, "in-sync");
        // Even with `--from-local`, ignored artifacts must stay excluded!
        assert.equal(checkMounts(swiftCons, { fromLocal: true })[0].state, "in-sync");
        pullMount(swiftCons, "sdk", { fromLocal: true });
        assert.equal(fs.existsSync(path.join(swiftCons, "Sources/SDK/.build/debug/cache.db")), false);
      }

      // 7. P2-1: CLI rejects extra args on `graft cache info` and `graft cache clean`
      const badInfo = spawnSync(process.execPath, [BIN, "cache", "info", "extra"], {
        cwd: consumer,
        encoding: "utf8",
        env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
      });
      assert.equal(badInfo.status, 1);
      const badClean = spawnSync(process.execPath, [BIN, "cache", "clean", "a", "b"], {
        cwd: consumer,
        encoding: "utf8",
        env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
      });
      assert.equal(badClean.status, 1);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevFileRemote === undefined) delete process.env.GRAFT_ALLOW_FILE_REMOTE;
      else process.env.GRAFT_ALLOW_FILE_REMOTE = prevFileRemote;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("linked local checkouts fetch origin/<ref> non-destructively on pull/--fetch (remote-ahead, local-ahead, diverged, offline, and --from-local)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-linked-fetch-"));
    try {
      const bare = path.join(root, "origin.git");
      const localLinked = path.join(root, "local-linked");
      const otherClone = path.join(root, "other-clone");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);

      // Seed origin via localLinked
      git(["clone", bare, localLinked], root);
      git(["config", "user.name", "Dev A"], localLinked);
      git(["config", "user.email", "a@graft.dev"], localLinked);
      git(["checkout", "-B", "main"], localLinked);
      writeFile(path.join(localLinked, "pkg/sdk.ts"), "export const ver = 1;\n");
      git(["add", "."], localLinked);
      git(["commit", "-m", "v1"], localLinked);
      git(["push", "-u", "origin", "main"], localLinked);

      // Second clone simulates a teammate / GitHub UI PR merge onto origin/main
      git(["clone", "-b", "main", bare, otherClone], root);
      git(["config", "user.name", "Dev B"], otherClone);
      git(["config", "user.email", "b@graft.dev"], otherClone);

      initGitRepo(consumer);
      addMount(consumer, {
        name: "sdk",
        repo: "acme/linked-sdk",
        local: localLinked,
        from: "pkg",
        to: "vendor/sdk",
      });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/sdk/sdk.ts"), "utf8").includes("ver = 1"));

      // Put uncommitted WIP in localLinked (must NEVER be touched by non-destructive fetch!)
      writeFile(path.join(localLinked, "pkg/sdk.ts"), "export const ver = 999_WIP;\n");
      const localMainBefore = git(["rev-parse", "refs/heads/main"], localLinked);

      // 1. Remote-ahead: teammate merges v2 onto origin/main while localLinked is stale!
      writeFile(path.join(otherClone, "pkg/sdk.ts"), "export const ver = 2;\n");
      git(["add", "."], otherClone);
      git(["commit", "-m", "v2 merged on GitHub"], otherClone);
      git(["push", "origin", "main"], otherClone);
      const remoteV2Sha = git(["rev-parse", "HEAD"], otherClone);

      // Offline status (no --fetch) does zero network calls -> still sees v1
      assert.equal(checkMounts(consumer, { fetchRemote: false })[0].state, "in-sync");

      // `checkMounts --fetch` fetches origin/main non-destructively and immediately sees `behind`!
      const [fetchedStatus] = checkMounts(consumer, { fetchRemote: true });
      assert.equal(fetchedStatus.state, "behind");
      assert.equal(fetchedStatus.upstreamCommit, remoteV2Sha);
      assert.match(fetchedStatus.sourceNote || "", /behind "origin\/main"/);

      // `pullMount` pulls v2 from origin/main while leaving localLinked HEAD, branch, and WIP untouched!
      const [pullV2] = pullMount(consumer, "sdk");
      assert.equal(pullV2.commit, remoteV2Sha);
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/sdk/sdk.ts"), "utf8").includes("ver = 2"));
      assert.equal(git(["rev-parse", "refs/heads/main"], localLinked), localMainBefore);
      assert.ok(fs.readFileSync(path.join(localLinked, "pkg/sdk.ts"), "utf8").includes("999_WIP"));

      // `doctorMounts` surfaces a clear non-fatal warning that local main is behind origin/main
      const docBehind = doctorMounts(consumer);
      assert.equal(docBehind.ok, true);
      assert.ok(docBehind.warnings.some((w) => w.includes('behind "origin/main"')));

      // 2. `--from-local` skips remote override and reads uncommitted WIP directly!
      const [wipPull] = pullMount(consumer, "sdk", { fromLocal: true });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/sdk/sdk.ts"), "utf8").includes("999_WIP"));
      assert.ok(wipPull.updated.includes("sdk.ts"));

      // Revert consumer back to v2, fast-forward localLinked to v2, then test local-ahead!
      pullMount(consumer, "sdk", { force: true });
      git(["checkout", "--", "pkg/sdk.ts"], localLinked);
      git(["merge", "--ff-only", "origin/main"], localLinked);

      // 3. Local-ahead: developer commits v3 locally without pushing yet -> pullMount picks local v3!
      writeFile(path.join(localLinked, "pkg/sdk.ts"), "export const ver = 3_LOCAL;\n");
      git(["add", "pkg/sdk.ts"], localLinked);
      git(["commit", "-m", "v3 local unpushed"], localLinked);
      const localV3Sha = git(["rev-parse", "HEAD"], localLinked);

      const [pullV3] = pullMount(consumer, "sdk");
      assert.equal(pullV3.commit, localV3Sha);
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/sdk/sdk.ts"), "utf8").includes("3_LOCAL"));

      // 4. Diverged: teammate pushes v4 to origin/main while localLinked has unpushed v3 -> keeps local v3 + clear warning!
      writeFile(path.join(otherClone, "pkg/sdk.ts"), "export const ver = 4_REMOTE;\n");
      git(["add", "."], otherClone);
      git(["commit", "-m", "v4 remote diverged"], otherClone);
      git(["push", "origin", "main"], otherClone);

      const [stDiv] = checkMounts(consumer, { fetchRemote: true });
      assert.equal(stDiv.upstreamCommit, localV3Sha);
      assert.match(stDiv.sourceNote || "", /have diverged/i);
      const docDiv = doctorMounts(consumer);
      assert.equal(docDiv.ok, true);
      assert.ok(docDiv.warnings.some((w) => w.includes("have diverged")));

      // 5. Offline fallback: remove bare remote -> pullMount still succeeds from local refs without crashing!
      const hiddenBare = path.join(root, "origin-offline.git");
      fs.renameSync(bare, hiddenBare);
      try {
        writeFile(path.join(localLinked, "pkg/sdk.ts"), "export const ver = 5_OFFLINE;\n");
        git(["add", "pkg/sdk.ts"], localLinked);
        git(["commit", "-m", "v5 offline"], localLinked);
        const [pullOffline] = pullMount(consumer, "sdk");
        assert.ok(fs.readFileSync(path.join(consumer, "vendor/sdk/sdk.ts"), "utf8").includes("5_OFFLINE"));
        assert.deepEqual(pullOffline.updated, ["sdk.ts"]);
      } finally {
        fs.renameSync(hiddenBare, bare);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
