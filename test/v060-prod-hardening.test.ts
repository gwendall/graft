import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  addMount,
  checkMounts,
  checkPeerDependencies,
  doctorMounts,
  formatReconcilePrMarkdown,
  inspectCache,
  matchesPatterns,
  pruneDeadStaleLocks,
  pullMount,
  reconcileMounts,
} from "../src/index.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["config", "user.email", "test@example.com"], dir);
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("v0.6.0 production hardening regressions", () => {
  it("partial clone ls-tree never fetches untouched blobs on unchanged tree or excluded-only upstream edits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v060-partial-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevFileRemote = process.env.GRAFT_ALLOW_FILE_REMOTE;
    const cacheDir = path.join(root, "cache");
    process.env.GRAFT_CACHE_DIR = cacheDir;
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

    try {
      const bare = path.join(root, "upstream.git");
      const seed = path.join(root, "seed");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      git(["config", "uploadpack.allowFilter", "true"], bare);
      git(["clone", bare, seed], root);
      git(["config", "user.name", "T"], seed);
      git(["config", "user.email", "t@t"], seed);
      git(["checkout", "-B", "main"], seed);

      // 3 MB unrelated blob + 20 files in mount + 1 excluded test file
      writeFile(path.join(seed, "huge/blob.bin"), "X".repeat(3 * 1024 * 1024));
      for (let i = 0; i < 20; i++) {
        writeFile(path.join(seed, `packages/ui/src/comp-${i}.ts`), `export const c${i} = ${i};\n`);
      }
      writeFile(path.join(seed, "packages/ui/src/comp-0.test.ts"), "export const t = 1;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "initial"], seed);
      git(["push", "-u", "origin", "main"], seed);

      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);
      addMount(consumer, {
        name: "ui",
        repo: pathToFileURL(bare).href,
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      // 1. Advance unrelated folder in upstream -> treeOid of packages/ui/src is identical!
      writeFile(path.join(seed, "other/readme.txt"), "unrelated change\n");
      git(["add", "."], seed);
      git(["commit", "-m", "unrelated"], seed);
      git(["push", "origin", "main"], seed);

      const [stUnrelated] = checkMounts(consumer, { fetchRemote: true });
      assert.equal(stUnrelated.state, "in-sync");
      assert.deepEqual(stUnrelated.upstreamChanged, []);

      // 2. Edit ONLY an excluded test file inside mount.from -> treeOid changes, but non-excluded blob OIDs match!
      writeFile(path.join(seed, "packages/ui/src/comp-0.test.ts"), "export const t = 2;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "excluded test edit"], seed);
      git(["push", "origin", "main"], seed);

      const [stExcluded] = checkMounts(consumer, { fetchRemote: true });
      assert.equal(stExcluded.state, "in-sync");
      assert.deepEqual(stExcluded.upstreamChanged, []);

      // 3. Edit 1 real file -> detected accurately, and 3 MB unused blob still never downloaded!
      writeFile(path.join(seed, "packages/ui/src/comp-3.ts"), "export const c3 = 300;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "real edit comp-3"], seed);
      git(["push", "origin", "main"], seed);

      const [stReal] = checkMounts(consumer, { fetchRemote: true });
      assert.equal(stReal.state, "behind");
      assert.deepEqual(stReal.upstreamChanged, ["comp-3.ts"]);
      assert.ok(inspectCache().totalBytes < 512 * 1024, "3MB unused blob must never be downloaded");
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevFileRemote === undefined) delete process.env.GRAFT_ALLOW_FILE_REMOTE;
      else process.env.GRAFT_ALLOW_FILE_REMOTE = prevFileRemote;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("doctorMounts groups repeated repo-level local-checkout warnings across multi-mount repos", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v060-group-"));
    try {
      const bare = path.join(root, "remote.git");
      const localUp = path.join(root, "local-up");
      const otherClone = path.join(root, "other-clone");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      git(["clone", bare, localUp], root);
      git(["config", "user.name", "T"], localUp);
      git(["config", "user.email", "t@t"], localUp);
      git(["checkout", "-B", "main"], localUp);
      writeFile(path.join(localUp, "pkg-a/a.ts"), "export const a = 1;\n");
      writeFile(path.join(localUp, "pkg-b/b.ts"), "export const b = 1;\n");
      writeFile(path.join(localUp, "pkg-c/c.ts"), "export const c = 1;\n");
      git(["add", "."], localUp);
      git(["commit", "-m", "init"], localUp);
      git(["push", "-u", "origin", "main"], localUp);

      // Push a newer commit from another machine so localUp's `main` is behind `origin/main`
      git(["clone", bare, otherClone], root);
      git(["config", "user.name", "T"], otherClone);
      git(["config", "user.email", "t@t"], otherClone);
      writeFile(path.join(otherClone, "README.md"), "remote ahead\n");
      git(["add", "."], otherClone);
      git(["commit", "-m", "remote ahead"], otherClone);
      git(["push", "origin", "main"], otherClone);
      git(["fetch", "origin"], localUp);

      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);
      addMount(consumer, { name: "a", repo: "acme/mono", local: localUp, from: "pkg-a", to: "vendor/a" });
      addMount(consumer, { name: "b", repo: "acme/mono", local: localUp, from: "pkg-b", to: "vendor/b" });
      addMount(consumer, { name: "c", repo: "acme/mono", local: localUp, from: "pkg-c", to: "vendor/c" });

      const doc = doctorMounts(consumer);
      const behindWarnings = doc.warnings.filter((w) => w.includes('behind "origin/main"'));
      assert.equal(behindWarnings.length, 1, `expected 1 grouped warning, got: ${JSON.stringify(behindWarnings)}`);
      assert.ok(behindWarnings[0].includes("Mounts (3)"), behindWarnings[0]);
      assert.equal(doc.mounts.length, 3);
      for (const m of doc.mounts) {
        assert.ok(m.localCheckoutWarning?.includes('behind "origin/main"'));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("checkPeerDependencies resolves workspace member package.json in pnpm monorepos and shell-quotes install hints", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v060-ws-"));
    try {
      // Simulate a pnpm workspace monorepo like `gwendall/here`:
      // root package.json has no `react`; `apps/web/package.json` has `react: 19.3.1`;
      // shared vendor mount lives at `packages/vendor/conversation/web` (no own package.json).
      writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
      writeFile(path.join(root, "package.json"), JSON.stringify({ name: "monorepo-root", private: true }));
      writeFile(
        path.join(root, "apps/web/package.json"),
        JSON.stringify({ name: "@app/web", dependencies: { react: "19.3.1", zod: "^3.23.0" } }),
      );
      writeFile(
        path.join(root, "apps/mobile/package.json"),
        JSON.stringify({ name: "@app/mobile", dependencies: { react: "19.3.0" } }),
      );
      fs.mkdirSync(path.join(root, "packages/vendor/conversation/web"), { recursive: true });
      fs.mkdirSync(path.join(root, "apps/mobile/src/vendor/ui"), { recursive: true });

      // 1. Shared vendor mount with no own package.json finds `react` in workspace apps/web/package.json!
      const sharedRes = checkPeerDependencies(root, "packages/vendor/conversation/web", {
        react: "^18.0.0 || ^19.0.0",
        zod: "^3.22.0",
        "missing-pkg": "^1.0.0 || ^2.0.0",
      });
      const reactRes = sharedRes.find((d) => d.name === "react")!;
      assert.equal(reactRes.status, "ok");
      assert.equal(reactRes.installed, "19.3.0"); // sorted apps/mobile before apps/web
      assert.equal(reactRes.packageJson, "apps/mobile/package.json");
      assert.equal(sharedRes.find((d) => d.name === "zod")?.status, "ok");
      assert.equal(sharedRes.find((d) => d.name === "missing-pkg")?.status, "missing");

      // 2. Mount INSIDE apps/mobile (which HAS its own package.json) must NOT mask missing `zod` from apps/web!
      const mobileRes = checkPeerDependencies(root, "apps/mobile/src/vendor/ui", {
        react: "^19.0.0",
        zod: "^3.22.0",
      });
      assert.equal(mobileRes.find((d) => d.name === "react")?.status, "ok");
      assert.equal(mobileRes.find((d) => d.name === "zod")?.status, "missing");

      // 3. Explicit `peerDepsFrom` overrides discovery
      const explicitRes = checkPeerDependencies(
        root,
        "apps/mobile/src/vendor/ui",
        { zod: "^3.22.0" },
        { peerDepsFrom: "apps/web/package.json" },
      );
      assert.equal(explicitRes[0].status, "ok");
      assert.equal(explicitRes[0].packageJson, "apps/web/package.json");

      // 4. Shell quoting for `||` ranges in PR Markdown install hint
      const pr = formatReconcilePrMarkdown({
        ok: true,
        exitCode: 0,
        mode: "pull",
        dryRun: false,
        changedLocal: true,
        pushedUpstream: false,
        hasConflicts: false,
        hasErrors: false,
        hasPeerDependencyIssues: true,
        requiresNativeRebuild: false,
        stagedPaths: ["graft.json"],
        mounts: [
          {
            name: "web",
            repo: "acme/kit",
            from: "web",
            to: "packages/vendor/web",
            ref: "main",
            initialState: "behind",
            finalState: "in-sync",
            action: "pulled",
            reason: null,
            pull: null,
            push: null,
            conflicts: [],
            error: null,
            peerDependencies: [
              { name: "react", required: "^18.0.0 || ^19.0.0", installed: null, status: "missing", packageJson: "package.json" },
              { name: "zod", required: "^3.22.0", installed: null, status: "missing", packageJson: "package.json" },
            ],
          },
        ],
        verification: null,
      });
      assert.ok(
        pr.body.includes("`pnpm add 'react@^18.0.0 || ^19.0.0' zod@^3.22.0`"),
        `expected shell-quoted install hint, got:\n${pr.body}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trailing-slash directory excludes match nested files while bare filenames stay exact", () => {
    assert.equal(matchesPatterns("Tests/Foo.swift", undefined, ["Tests/"]), false);
    assert.equal(matchesPatterns("Tests/Sub/Bar.swift", undefined, ["Tests/"]), false);
    assert.equal(matchesPatterns("Testing.swift", undefined, ["Tests/"]), true);
    assert.equal(matchesPatterns("UI/Button.swift", undefined, ["UI/"]), false);
    assert.equal(matchesPatterns("UIKit.swift", undefined, ["UI/"]), true);
    assert.equal(matchesPatterns("blocker", undefined, ["blocker"]), false);
    assert.equal(matchesPatterns("blocker/sub.ts", undefined, ["blocker"]), true);
    assert.equal(matchesPatterns("README.md", undefined, ["README.md"]), false);
    assert.equal(matchesPatterns("src/README.md", undefined, ["README.md"]), true);
  });

  it("pruneDeadStaleLocks reaps dead-PID locks while preserving live-PID locks and keeping doctor read-only", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v060-locks-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const cacheDir = path.join(root, "cache");
    process.env.GRAFT_CACHE_DIR = cacheDir;
    try {
      const locksDir = path.join(cacheDir, "locks");
      fs.mkdirSync(locksDir, { recursive: true });
      const deadLock = path.join(locksDir, "repo-dead0001.lock");
      fs.mkdirSync(deadLock);
      writeFile(path.join(deadLock, "pid"), "2147483647:1000:dead\n");
      const past = new Date(Date.now() - 120_000);
      fs.utimesSync(deadLock, past, past);

      const liveLock = path.join(locksDir, "repo-live0001.lock");
      fs.mkdirSync(liveLock);
      writeFile(path.join(liveLock, "pid"), `${process.pid}:${Date.now()}:live\n`);
      const oldLive = new Date(Date.now() - 300_000);
      fs.utimesSync(liveLock, oldLive, oldLive);

      // inspectCache is read-only
      assert.equal(inspectCache().staleLocks.length, 1);
      assert.equal(fs.existsSync(deadLock), true);

      // pruneDeadStaleLocks reaps deadLock and leaves liveLock untouched
      const reaped = pruneDeadStaleLocks({ minAgeMs: 60_000 });
      assert.deepEqual(reaped, ["repo-dead0001.lock"]);
      assert.equal(fs.existsSync(deadLock), false);
      assert.equal(fs.existsSync(liveLock), true);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("action.yml uses REST API (never GraphQL gh pr edit) and fanout/action.yml exists", () => {
    let repoRoot = import.meta.dirname;
    while (!fs.existsSync(path.join(repoRoot, "action.yml")) && path.dirname(repoRoot) !== repoRoot) {
      repoRoot = path.dirname(repoRoot);
    }
    const actionYml = fs.readFileSync(path.join(repoRoot, "action.yml"), "utf8");
    assert.ok(!actionYml.includes('"edit"'), "action.yml must not call GraphQL `gh pr edit` (fails without read:org)");
    assert.ok(actionYml.includes('"PATCH"'), "action.yml must update existing PRs via REST API PATCH");
    assert.ok(actionYml.includes("post-sync-command:"), "action.yml must expose post-sync-command input");
    assert.ok(actionYml.includes("ssh-key:"), "action.yml must expose ssh-key input");
    assert.ok(actionYml.includes('"$MOUNT_ARG" = "all"'), "action.yml must normalize mount=all / wildcard / CSV to all mounts");
    assert.ok(actionYml.includes("group-upstream-prs:"), "action.yml must expose group-upstream-prs input");
    assert.ok(actionYml.includes("groupedPushes"), "action.yml must group upstream PRs by (repo, branch)");
    assert.ok(actionYml.includes("pulls/${prNum}/merge"), "action.yml must support REST merge fallback when auto-merge is disabled");
    assert.ok(actionYml.includes('mergeable_state === "unknown"'), "action.yml must retry when GitHub mergeable_state is still unknown right after push");
    assert.ok(actionYml.includes("if (/Auto merge is not allowed/i.test(msg))"), "action.yml must only emit auto-merge-disabled notice when auto-merge is actually disabled");
    assert.ok(actionYml.includes("canSkipViaOpenPr"), "action.yml must skip redundant install/verify when open PR matches upstream HEAD");

    const fanoutYml = fs.readFileSync(path.join(repoRoot, "fanout/action.yml"), "utf8");
    assert.ok(fanoutYml.includes("dispatches"), "fanout/action.yml must dispatch repository_dispatch events");
    assert.ok(fanoutYml.includes("fail-on-error"), "fanout/action.yml must support fault-isolated fail-on-error");
    assert.ok(
      fanoutYml.includes('mountList.length === 1 && mountList[0] !== "all" ? mountList[0] : ""'),
      "fanout/action.yml must not send sentinel 'all' or CSV in client_payload.mount",
    );
  });

  it("reconcileMounts groups multi-mount pushes targeting the same (repo, ref) onto one atomic upstream branch", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v070-grouped-push-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevLinks = process.env.GRAFT_LINKS_FILE;
    const prevAllowFile = process.env.GRAFT_ALLOW_FILE_REMOTE;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    process.env.GRAFT_LINKS_FILE = path.join(root, "links.json");
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";
    try {
      const bare = path.join(root, "monorepo.git");
      const seed = path.join(root, "seed");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      fs.mkdirSync(seed, { recursive: true });
      fs.mkdirSync(consumer, { recursive: true });

      git(["init", "--bare", "-b", "main"], bare);
      git(["init", "-b", "main"], seed);
      git(["config", "user.email", "t@t.dev"], seed);
      git(["config", "user.name", "Test"], seed);
      writeFile(path.join(seed, "shared/core/index.ts"), "export const CORE = 1;\n");
      writeFile(path.join(seed, "shared/web/index.ts"), "export const WEB = 1;\n");
      writeFile(path.join(seed, "shared/native/index.ts"), "export const NATIVE = 1;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "init"], seed);
      git(["remote", "add", "origin", bare], seed);
      git(["push", "-u", "origin", "main"], seed);

      git(["init", "-b", "main"], consumer);
      git(["config", "user.email", "t@t.dev"], consumer);
      git(["config", "user.name", "Test"], consumer);
      const repoUrl = pathToFileURL(bare).href;
      addMount(consumer, { name: "core", repo: repoUrl, from: "shared/core", to: "vendor/core", ref: "main" });
      addMount(consumer, { name: "web", repo: repoUrl, from: "shared/web", to: "vendor/web", ref: "main" });
      addMount(consumer, { name: "native", repo: repoUrl, from: "shared/native", to: "vendor/native", ref: "main" });

      // Edit 2 of 3 mounts locally -> should group onto ONE branch `graft/reconcile/app/monorepo`
      writeFile(path.join(consumer, "vendor/core/index.ts"), "export const CORE = 2;\nexport const HEIC = true;\n");
      writeFile(path.join(consumer, "vendor/web/index.ts"), "export const WEB = 2;\nexport const USE_HEIC = true;\n");

      // Dry-run previews the exact grouped branch
      const plan = reconcileMounts(consumer, {
        mode: "both",
        branchPrefix: "graft/reconcile/app",
        remote: true,
        dryRun: true,
      });
      const planCore = plan.mounts.find((m) => m.name === "core");
      const planWeb = plan.mounts.find((m) => m.name === "web");
      assert.ok(planCore?.reason?.includes("graft/reconcile/app/monorepo"), `unexpected dryRun reason: ${planCore?.reason}`);
      assert.ok(planWeb?.reason?.includes("graft/reconcile/app/monorepo"), `unexpected dryRun reason: ${planWeb?.reason}`);

      // Run 1: pushes BOTH mounts onto ONE shared branch in a single remote push
      const run1 = reconcileMounts(consumer, {
        mode: "both",
        branchPrefix: "graft/reconcile/app",
        remote: true,
      });
      assert.equal(run1.ok, true);
      assert.equal(run1.pushedUpstream, true);
      const r1Core = run1.mounts.find((m) => m.name === "core");
      const r1Web = run1.mounts.find((m) => m.name === "web");
      const r1Native = run1.mounts.find((m) => m.name === "native");
      assert.equal(r1Core?.action, "pushed");
      assert.equal(r1Web?.action, "pushed");
      assert.equal(r1Native?.action, "noop");
      assert.equal(r1Core?.push?.branch, "graft/reconcile/app/monorepo");
      assert.equal(r1Web?.push?.branch, "graft/reconcile/app/monorepo");
      assert.equal(r1Core?.push?.remotePushed, true);
      assert.equal(r1Web?.push?.remotePushed, true);

      // Verify ONLY ONE branch exists on bare remote (aside from main) and contains BOTH files atomically!
      const branches = git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], bare).split(/\r?\n/).sort();
      assert.deepEqual(branches, ["graft/reconcile/app/monorepo", "main"]);
      assert.match(git(["show", "graft/reconcile/app/monorepo:shared/core/index.ts"], bare), /HEIC = true/);
      assert.match(git(["show", "graft/reconcile/app/monorepo:shared/web/index.ts"], bare), /USE_HEIC = true/);

      // Run 2 (idempotent): same edits still unmerged -> remoteUpToDate=true, remotePushed=false!
      const run2 = reconcileMounts(consumer, {
        mode: "both",
        branchPrefix: "graft/reconcile/app",
        remote: true,
      });
      assert.equal(run2.ok, true);
      assert.equal(run2.pushedUpstream, true);
      const r2Core = run2.mounts.find((m) => m.name === "core");
      const r2Web = run2.mounts.find((m) => m.name === "web");
      assert.equal(r2Core?.push?.remotePushed, false);
      assert.equal(r2Core?.push?.remoteUpToDate, true);
      assert.equal(r2Web?.push?.remotePushed, false);
      assert.equal(r2Web?.push?.remoteUpToDate, true);

      // Run 3: edit web further -> updates the same grouped branch cleanly!
      writeFile(path.join(consumer, "vendor/web/index.ts"), "export const WEB = 3;\nexport const USE_HEIC = true;\n");
      const run3 = reconcileMounts(consumer, {
        mode: "both",
        branchPrefix: "graft/reconcile/app",
        remote: true,
      });
      assert.equal(run3.ok, true);
      assert.equal(run3.mounts.find((m) => m.name === "web")?.push?.remotePushed, true);
      assert.match(git(["show", "graft/reconcile/app/monorepo:shared/web/index.ts"], bare), /WEB = 3/);
      assert.match(git(["show", "graft/reconcile/app/monorepo:shared/core/index.ts"], bare), /HEIC = true/);

      // Opt-out (`groupByRepo: false`) pushes separate per-mount branches as before
      const separate = reconcileMounts(consumer, {
        mode: "both",
        branchPrefix: "graft/sep",
        remote: true,
        groupByRepo: false,
      });
      assert.equal(separate.ok, true);
      assert.equal(separate.mounts.find((m) => m.name === "core")?.push?.branch, "graft/sep/core");
      assert.equal(separate.mounts.find((m) => m.name === "web")?.push?.branch, "graft/sep/web");
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevLinks === undefined) delete process.env.GRAFT_LINKS_FILE;
      else process.env.GRAFT_LINKS_FILE = prevLinks;
      if (prevAllowFile === undefined) delete process.env.GRAFT_ALLOW_FILE_REMOTE;
      else process.env.GRAFT_ALLOW_FILE_REMOTE = prevAllowFile;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
