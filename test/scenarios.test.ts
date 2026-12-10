import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  addMount,
  checkMounts,
  doctorMounts,
  expandRepoCandidates,
  linkRepo,
  listLinks,
  LOCAL_LINKS_FILENAME,
  pullMount,
  pushMount,
  readManifest,
  removeMount,
  stripProvenanceHeader,
  unlinkRepo,
  watchMounts,
  type WatchEvent,
} from "../src/index.js";

process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

import { GRAFT_BIN as BIN_PATH } from "./_bin.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  git(["config", "user.email", "scenario@example.com"], dir);
  git(["config", "user.name", "Scenario Bot"], dir);
}

describe("graft v0.2 multi-machine, migration & remote push scenarios", () => {
  it("migrates seamlessly across Machine A (local), Machine B (different layout + graft link), and Machine C (remote-only push)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-machines-"));
    const prevConfigDir = process.env.GRAFT_CONFIG_DIR;
    const prevCacheDir = process.env.GRAFT_CACHE_DIR;

    try {
      // Bare remotes simulating GitHub
      const upstreamBare = path.join(root, "remotes", "design-system.git");
      const consumerBare = path.join(root, "remotes", "mobile-app.git");
      fs.mkdirSync(upstreamBare, { recursive: true });
      fs.mkdirSync(consumerBare, { recursive: true });
      git(["init", "--bare", "-b", "main"], upstreamBare);
      git(["init", "--bare", "-b", "main"], consumerBare);
      const upstreamUrl = pathToFileURL(upstreamBare).href;
      const consumerUrl = pathToFileURL(consumerBare).href;

      // --- MACHINE A (author's primary Mac) ---
      process.env.GRAFT_CONFIG_DIR = path.join(root, "machineA-config");
      process.env.GRAFT_CACHE_DIR = path.join(root, "machineA-cache");

      const macAUpstream = path.join(root, "macA", "design-system");
      const macAConsumer = path.join(root, "macA", "mobile-app");
      initGitRepo(macAUpstream);
      git(["remote", "add", "origin", upstreamUrl], macAUpstream);
      fs.mkdirSync(path.join(macAUpstream, "packages/ui/src"), { recursive: true });
      fs.writeFileSync(path.join(macAUpstream, "packages/ui/src/Button.tsx"), "export const Button = () => 'v1';\n");
      git(["add", "."], macAUpstream);
      git(["commit", "-m", "v1 button"], macAUpstream);
      git(["push", "-u", "origin", "main"], macAUpstream);

      initGitRepo(macAConsumer);
      git(["remote", "add", "origin", consumerUrl], macAConsumer);

      // Add mount using --local on Machine A while pointing repo at remote URL
      addMount(macAConsumer, {
        name: "ui",
        repo: upstreamUrl,
        local: "../design-system",
        from: "packages/ui/src",
        to: "src/vendor/ui",
      });

      // Verify graft.json has NO machine-specific `local` path committed!
      const manifestA = readManifest(macAConsumer);
      assert.equal(manifestA.mounts.ui.local, undefined);
      // Verify .graft.local.json is auto-ignored by .git/info/exclude (never shows in git status!)
      assert.ok(fs.existsSync(path.join(macAConsumer, LOCAL_LINKS_FILENAME)));
      const untrackedA = git(["status", "--porcelain"], macAConsumer);
      assert.ok(!untrackedA.includes(LOCAL_LINKS_FILENAME));

      git(["add", "."], macAConsumer);
      git(["commit", "-m", "add grafted ui"], macAConsumer);
      git(["push", "-u", "origin", "main"], macAConsumer);

      // Upstream gets a v2 update
      fs.writeFileSync(path.join(macAUpstream, "packages/ui/src/Button.tsx"), "export const Button = () => 'v2';\n");
      git(["add", "."], macAUpstream);
      git(["commit", "-m", "v2 button"], macAUpstream);
      git(["push", "origin", "main"], macAUpstream);

      // --- MACHINE B (second Mac / teammate with completely different directory structure) ---
      process.env.GRAFT_CONFIG_DIR = path.join(root, "machineB-config");
      process.env.GRAFT_CACHE_DIR = path.join(root, "machineB-cache");

      const macBUpstream = path.join(root, "macB", "nested", "org", "ds");
      const macBConsumer = path.join(root, "macB", "apps", "mobile");
      git(["clone", upstreamUrl, macBUpstream], root);
      git(["clone", consumerUrl, macBConsumer], root);

      // Link upstream ONCE at machine level on Machine B
      const linked = linkRepo("ui", macBUpstream, { cwd: macBConsumer });
      assert.equal(linked.scope, "machine");
      assert.equal(listLinks({ cwd: macBConsumer }).machine.length, 1);

      // Pull on Machine B resolves via machine-link and gets v2 cleanly!
      const pullB = pullMount(macBConsumer, "ui");
      assert.equal(pullB[0].resolvedVia, "machine-link");
      assert.deepEqual(pullB[0].updated, ["Button.tsx"]);
      assert.ok(fs.readFileSync(path.join(macBConsumer, "src/vendor/ui/Button.tsx"), "utf8").includes("'v2'"));
      assert.equal(doctorMounts(macBConsumer).ok, true);

      unlinkRepo("ui", { cwd: macBConsumer });
      assert.equal(listLinks({ cwd: macBConsumer }).machine.length, 0);

      // --- MACHINE C (lightweight laptop / cloud agent with ZERO local clone of upstream!) ---
      process.env.GRAFT_CONFIG_DIR = path.join(root, "machineC-config");
      process.env.GRAFT_CACHE_DIR = path.join(root, "machineC-cache");

      const macCConsumer = path.join(root, "macC", "mobile");
      git(["clone", consumerUrl, macCConsumer], root);
      git(["config", "user.email", "machineC@example.com"], macCConsumer);
      git(["config", "user.name", "Machine C"], macCConsumer);

      // Pull v2 directly from remote cache (no local checkout!)
      const pullC = pullMount(macCConsumer, "ui");
      assert.equal(pullC[0].resolvedVia, "remote-cache");
      assert.ok(fs.readFileSync(path.join(macCConsumer, "src/vendor/ui/Button.tsx"), "utf8").includes("'v2'"));

      // Machine C fixes a bug locally and pushes a clean PR branch straight to remote origin!
      const btnC = path.join(macCConsumer, "src/vendor/ui/Button.tsx");
      fs.writeFileSync(btnC, fs.readFileSync(btnC, "utf8").replace("'v2'", "'v2-fixed-from-C'"));

      const pushC = pushMount(macCConsumer, "ui", {
        branch: "graft/fix-from-machine-c",
        commitMessage: "fix(ui): fix button from lightweight laptop",
        remote: true,
      });
      assert.equal(pushC[0].remotePushed, true);
      assert.equal(pushC[0].isolatedWorktree, true);
      assert.deepEqual(pushC[0].pushed, ["Button.tsx"]);

      // Verify the bare remote actually received the clean header-stripped branch!
      const remoteBranchText = git(["show", "graft/fix-from-machine-c:packages/ui/src/Button.tsx"], upstreamBare);
      assert.equal(remoteBranchText, "export const Button = () => 'v2-fixed-from-C';");
      assert.ok(!remoteBranchText.includes("@graft-source"));
    } finally {
      if (prevConfigDir === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevConfigDir;
      if (prevCacheDir === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCacheDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("graft v0.2 multi-agent isolation & WIP protection", () => {
  it("never steals another agent's branch or accidentally pulls uncommitted WIP unless --from-local is passed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-agents-"));
    try {
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");
      initGitRepo(upstream);
      initGitRepo(consumer);

      fs.mkdirSync(path.join(upstream, "src"), { recursive: true });
      fs.writeFileSync(path.join(upstream, "src/core.ts"), "export const VER = 'main-v1';\n");
      git(["add", "."], upstream);
      git(["commit", "-m", "main v1"], upstream);

      addMount(consumer, {
        name: "core",
        repo: "acme/upstream",
        local: "../upstream",
        from: "src",
        to: "vendor/core",
      });

      // Agent 1 switches upstream to a feature branch and leaves uncommitted WIP!
      git(["checkout", "-b", "feat/agent1-wip"], upstream);
      fs.writeFileSync(path.join(upstream, "src/core.ts"), "export const VER = 'UNCOMMITTED-AGENT1-WIP';\n");

      // Agent 2 runs `graft pull` -> must read cleanly from `main`, NOT Agent 1's WIP!
      const pullClean = pullMount(consumer, "core");
      assert.ok(pullClean[0].sourceNote?.includes("feat/agent1-wip"));
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/core/core.ts"), "utf8").includes("main-v1"));
      // Agent 1's branch and uncommitted WIP are 100% untouched!
      assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], upstream), "feat/agent1-wip");
      assert.ok(fs.readFileSync(path.join(upstream, "src/core.ts"), "utf8").includes("UNCOMMITTED-AGENT1-WIP"));

      // Agent 2 edits consumer and pushes a PR branch -> isolated worktree must leave Agent 1 untouched!
      const cFile = path.join(consumer, "vendor/core/core.ts");
      fs.writeFileSync(cFile, fs.readFileSync(cFile, "utf8").replace("main-v1", "agent2-hotfix"));
      const pushed = pushMount(consumer, "core", {
        branch: "graft/agent2-hotfix",
        commitMessage: "fix: hotfix from agent 2",
      });
      assert.equal(pushed[0].isolatedWorktree, true);
      assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], upstream), "feat/agent1-wip");
      assert.ok(fs.readFileSync(path.join(upstream, "src/core.ts"), "utf8").includes("UNCOMMITTED-AGENT1-WIP"));
      assert.ok(git(["show", "graft/agent2-hotfix:src/core.ts"], upstream).includes("agent2-hotfix"));

      // Explicit `--from-local` intentionally pulls Agent 1's local WIP when requested
      const pullWip = pullMount(consumer, "core", { fromLocal: true, force: true });
      assert.equal(pullWip[0].sourceNote, null);
      assert.ok(fs.readFileSync(cFile, "utf8").includes("UNCOMMITTED-AGENT1-WIP"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("graft v0.2 deep shallow-cache 3-way merge & immutable ref pinning", () => {
  it("recovers true 3-way merge ancestor even when remote moved >25 commits past a shallow cache", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-deep-"));
    const prevCacheDir = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "upstream.git");
      const work = path.join(root, "work");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(work, "src/deep.ts"),
        "export const TOP = 1;\nexport const MID1 = 2;\nexport const MID2 = 3;\nexport const MID3 = 4;\nexport const BOT = 5;\n",
      );
      git(["add", "."], work);
      git(["commit", "-m", "base commit"], work);
      git(["push", "-u", "origin", "main"], work);

      // Consumer adds mount from remote bare URL at commit #1
      initGitRepo(consumer);
      addMount(consumer, {
        name: "deep",
        repo: bareUrl,
        from: "src",
        to: "vendor/deep",
      });

      // Consumer edits TOP locally
      const localFile = path.join(consumer, "vendor/deep/deep.ts");
      fs.writeFileSync(localFile, fs.readFileSync(localFile, "utf8").replace("TOP = 1", "TOP = 999"));

      // Upstream advances 26 commits (exceeding --depth 20 shallow cache!) and edits BOT
      for (let i = 1; i <= 25; i++) {
        fs.writeFileSync(path.join(work, "src/churn.txt"), `commit ${i}\n`);
        git(["add", "."], work);
        git(["commit", "-m", `churn ${i}`], work);
      }
      fs.writeFileSync(
        path.join(work, "src/deep.ts"),
        fs.readFileSync(path.join(work, "src/deep.ts"), "utf8").replace("BOT = 5", "BOT = 555"),
      );
      git(["add", "."], work);
      git(["commit", "-m", "commit 26 update BOT"], work);
      git(["push", "origin", "main"], work);

      // Simulate a fresh machine with a cold shallow cache!
      fs.rmSync(process.env.GRAFT_CACHE_DIR, { recursive: true, force: true });

      const pulled = pullMount(consumer, "deep");
      assert.deepEqual(pulled[0].merged, ["deep.ts"]);
      assert.deepEqual(pulled[0].conflicts, []);
      const finalText = stripProvenanceHeader(fs.readFileSync(localFile, "utf8"), "deep.ts");
      assert.ok(finalText.includes("TOP = 999"));
      assert.ok(finalText.includes("BOT = 555"));
    } finally {
      if (prevCacheDir === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCacheDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports pinning mounts to immutable Git tags AND exact 40-char commit SHAs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-pin-"));
    const prevCacheDir = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "upstream.git");
      const work = path.join(root, "work");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/lib.ts"), "export const RELEASE = 'v1.0.0';\n");
      git(["add", "."], work);
      git(["commit", "-m", "release v1.0.0"], work);
      const v1Sha = git(["rev-parse", "HEAD"], work);
      git(["tag", "v1.0.0"], work);

      // Push breaking v2 to main
      fs.writeFileSync(path.join(work, "src/lib.ts"), "export const RELEASE = 'v2-breaking';\n");
      git(["add", "."], work);
      git(["commit", "-m", "v2 breaking"], work);
      git(["push", "-u", "origin", "main", "--tags"], work);

      const consumerTag = path.join(root, "consumer-tag");
      const consumerSha = path.join(root, "consumer-sha");
      initGitRepo(consumerTag);
      initGitRepo(consumerSha);

      addMount(consumerTag, { name: "lib", repo: bareUrl, ref: "v1.0.0", from: "src", to: "vendor/lib" });
      addMount(consumerSha, { name: "lib", repo: bareUrl, ref: v1Sha, from: "src", to: "vendor/lib" });

      assert.ok(fs.readFileSync(path.join(consumerTag, "vendor/lib/lib.ts"), "utf8").includes("v1.0.0"));
      assert.ok(fs.readFileSync(path.join(consumerSha, "vendor/lib/lib.ts"), "utf8").includes("v1.0.0"));

      // Subsequent pull stays cleanly pinned to v1.0.0 / exact SHA
      pullMount(consumerTag, "lib");
      pullMount(consumerSha, "lib");
      assert.ok(fs.readFileSync(path.join(consumerTag, "vendor/lib/lib.ts"), "utf8").includes("v1.0.0"));
      assert.ok(fs.readFileSync(path.join(consumerSha, "vendor/lib/lib.ts"), "utf8").includes("v1.0.0"));
      assert.equal(readManifest(consumerSha).mounts.lib.commit, v1Sha);
    } finally {
      if (prevCacheDir === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCacheDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("graft v0.2 concurrency, overlap guards, polling watch, remove & doctor", () => {
  it("handles 4 concurrent CLI processes pulling from the exact same cold remote cache without lock corruption", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-concurrent-"));
    const cacheDir = path.join(root, "shared-cache");
    try {
      const bare = path.join(root, "upstream.git");
      const work = path.join(root, "work");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/index.ts"), "export const PARALLEL = true;\n");
      git(["add", "."], work);
      git(["commit", "-m", "init"], work);
      git(["push", "-u", "origin", "main"], work);

      const consumers = [1, 2, 3, 4].map((i) => {
        const dir = path.join(root, `c${i}`);
        initGitRepo(dir);
        fs.writeFileSync(
          path.join(dir, "graft.json"),
          JSON.stringify({
            version: 1,
            mounts: {
              kit: { repo: bareUrl, from: "src", to: "vendor/kit", ref: "main", header: true, files: {} },
            },
          }),
        );
        return dir;
      });

      const runs = consumers.map(
        (dir) =>
          new Promise<{ code: number | null; stderr: string; dir: string }>((resolve) => {
            const child = spawn(process.execPath, [BIN_PATH, "pull", "--cwd", dir], {
              env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stderr = "";
            child.stderr.on("data", (d) => { stderr += String(d); });
            child.on("close", (code) => resolve({ code, stderr, dir }));
          }),
      );

      const results = await Promise.all(runs);
      for (const r of results) {
        assert.equal(r.code, 0, `Worker failed with stderr: ${r.stderr}`);
        assert.ok(fs.readFileSync(path.join(r.dir, "vendor/kit/index.ts"), "utf8").includes("PARALLEL = true"));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks overlapping destinations, supports polling watch without manifest churn, removeMount, doctor, and SSH/HTTPS expansion", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-misc-"));
    const prevProto = process.env.GRAFT_GIT_PROTOCOL;
    let handle = null;
    try {
      // Protocol expansion checks
      delete process.env.GRAFT_GIT_PROTOCOL;
      assert.deepEqual(expandRepoCandidates("acme/ui"), [
        "https://github.com/acme/ui.git",
        "git@github.com:acme/ui.git",
      ]);
      process.env.GRAFT_GIT_PROTOCOL = "ssh";
      assert.deepEqual(expandRepoCandidates("acme/ui"), [
        "git@github.com:acme/ui.git",
        "https://github.com/acme/ui.git",
      ]);
      assert.equal(expandRepoCandidates("gitlab:acme/group/ui")[0], "git@gitlab.com:acme/group/ui.git");
      assert.equal(expandRepoCandidates("bitbucket:acme/ui")[0], "git@bitbucket.org:acme/ui.git");

      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");
      initGitRepo(upstream);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(upstream, "src"), { recursive: true });
      fs.writeFileSync(path.join(upstream, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], upstream);
      git(["commit", "-m", "init"], upstream);

      addMount(consumer, { name: "ui", repo: "acme/upstream", local: "../upstream", from: "src", to: "vendor/ui" });

      // Overlapping destination must throw
      assert.throws(
        () => addMount(consumer, { name: "nested", repo: "acme/upstream", local: "../upstream", from: "src", to: "vendor/ui/sub" }),
        /overlaps/,
      );
      assert.throws(
        () => addMount(consumer, { name: "parent", repo: "acme/upstream", local: "../upstream", from: "src", to: "vendor" }),
        /overlaps/,
      );

      // Polling watch mirrors edits & keeps graft.json untouched!
      const manifestBefore = fs.readFileSync(path.join(consumer, "graft.json"), "utf8");
      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "ui",
        pollIntervalMs: 80,
        onEvent: (ev) => events.push(ev),
      });
      fs.writeFileSync(path.join(upstream, "src/a.ts"), "export const A = 42;\n");
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;

      assert.ok(fs.readFileSync(path.join(consumer, "vendor/ui/a.ts"), "utf8").includes("A = 42"));
      assert.ok(events.some((e) => e.type === "watching" && e.mode === "poll"));
      assert.ok(events.some((e) => e.type === "synced" && e.file === "a.ts"));
      assert.equal(fs.readFileSync(path.join(consumer, "graft.json"), "utf8"), manifestBefore);

      // Doctor reports dirty upstream warning cleanly
      const doc = doctorMounts(consumer);
      assert.equal(doc.ok, true);
      assert.ok(doc.warnings.some((w) => w.includes("uncommitted")));

      // removeMount with deleteFiles removes both mount and synced files
      const removed = removeMount(consumer, "ui", { deleteFiles: true });
      assert.equal(removed.deletedFiles, 1);
      assert.equal(fs.existsSync(path.join(consumer, "vendor/ui/a.ts")), false);
      assert.equal(Object.keys(readManifest(consumer).mounts).length, 0);
    } finally {
      handle?.close();
      if (prevProto === undefined) delete process.env.GRAFT_GIT_PROTOCOL;
      else process.env.GRAFT_GIT_PROTOCOL = prevProto;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
