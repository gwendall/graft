import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { addMount, reconcileMounts, checkMounts } from "../src/index.mjs";

const BIN = path.resolve(import.meta.dirname, "../bin/graft.mjs");

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir, { bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) {
    git(["init", "--bare", "-b", "main"], dir);
    return;
  }
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Graft Test"], dir);
  git(["config", "user.email", "test@graft.local"], dir);
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-reconcile-"));
  const bareOrigin = path.join(root, "origin.git");
  const upstream = path.join(root, "upstream");
  const consumer = path.join(root, "consumer");

  initGitRepo(bareOrigin, { bare: true });
  initGitRepo(upstream);
  git(["remote", "add", "origin", bareOrigin], upstream);
  writeFile(
    path.join(upstream, "shared/kit/alpha.ts"),
    ["export const A = 1;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
  );
  git(["add", "-A"], upstream);
  git(["commit", "-m", "init kit"], upstream);
  git(["push", "-u", "origin", "main"], upstream);

  initGitRepo(consumer);
  writeFile(path.join(consumer, "README.md"), "# consumer\n");
  git(["add", "-A"], consumer);
  git(["commit", "-m", "init consumer"], consumer);

  addMount(consumer, {
    name: "kit",
    repo: `file://${bareOrigin}`,
    from: "shared/kit",
    to: "src/vendor/kit",
    ref: "main",
  });

  return { root, bareOrigin, upstream, consumer };
}

describe("graft reconcile (autonomous bidirectional reconciliation)", () => {
  it("reports noop when in-sync, pulls when behind, and runs optional --verify", () => {
    const { root, upstream, consumer } = createFixture();
    try {
      const noop = reconcileMounts(consumer, { remote: false });
      assert.equal(noop.ok, true);
      assert.equal(noop.exitCode, 0);
      assert.equal(noop.changedLocal, false);
      assert.equal(noop.pushedUpstream, false);
      assert.equal(noop.mounts[0].action, "noop");

      // Advance upstream
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 10;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream bump A"], upstream);
      git(["push", "origin", "main"], upstream);

      // Dry-run does not mutate local files
      const plan = reconcileMounts(consumer, { dryRun: true });
      assert.equal(plan.exitCode, 0);
      assert.equal(plan.mounts[0].action, "would-pull");
      assert.equal(plan.changedLocal, false);

      // Real pull + passing verification
      const pulled = reconcileMounts(consumer, { verify: "node -e 'process.exit(0)'" });
      assert.equal(pulled.ok, true);
      assert.equal(pulled.exitCode, 0);
      assert.equal(pulled.changedLocal, true);
      assert.equal(pulled.mounts[0].action, "pulled");
      assert.equal(pulled.mounts[0].finalState, "in-sync");
      assert.equal(pulled.verification?.ok, true);
      assert.match(fs.readFileSync(path.join(consumer, "src/vendor/kit/alpha.ts"), "utf8"), /export const A = 10;/);

      // Advance upstream again + failing verification -> exitCode 3
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 20;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream bump A to 20"], upstream);
      git(["push", "origin", "main"], upstream);

      const failVerify = reconcileMounts(consumer, { verify: "node -e 'console.error(\"boom\"); process.exit(1)'" });
      assert.equal(failVerify.ok, false);
      assert.equal(failVerify.exitCode, 3);
      assert.equal(failVerify.changedLocal, true);
      assert.equal(failVerify.verification?.ok, false);
      assert.match(failVerify.verification?.output || "", /boom/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("pushes local edits idempotently to a deterministic PR branch without redundant force-pushes", () => {
    const { root, bareOrigin, consumer } = createFixture();
    try {
      const alphaPath = path.join(consumer, "src/vendor/kit/alpha.ts");
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("E = 5;", "E = 55;"), "utf8");

      // Mode=pull skips pushing local edits
      const pullOnly = reconcileMounts(consumer, { mode: "pull", remote: true });
      assert.equal(pullOnly.exitCode, 0);
      assert.equal(pullOnly.mounts[0].action, "skipped");
      assert.equal(pullOnly.pushedUpstream, false);

      // Run 1: pushes branch graft/reconcile/kit to origin
      const run1 = reconcileMounts(consumer, { remote: true });
      assert.equal(run1.exitCode, 0);
      assert.equal(run1.pushedUpstream, true);
      assert.equal(run1.mounts[0].action, "pushed");
      assert.equal(run1.mounts[0].push?.branch, "graft/reconcile/kit");
      assert.equal(run1.mounts[0].push?.remotePushed, true);
      const sha1 = git(["rev-parse", "refs/heads/graft/reconcile/kit"], bareOrigin);
      assert.ok(sha1.length === 40);

      // Run 2 (same edits still unmerged): skips redundant force-push!
      const run2 = reconcileMounts(consumer, { remote: true });
      assert.equal(run2.exitCode, 0);
      assert.equal(run2.mounts[0].action, "pushed");
      assert.equal(run2.mounts[0].push?.remotePushed, false);
      assert.equal(run2.mounts[0].push?.remoteUpToDate, true);
      assert.equal(git(["rev-parse", "refs/heads/graft/reconcile/kit"], bareOrigin), sha1);

      // Run 3 (consumer adds a second local edit): force-updates same branch cleanly!
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("D = 4;", "D = 44;"), "utf8");
      const run3 = reconcileMounts(consumer, { remote: true });
      assert.equal(run3.exitCode, 0);
      assert.equal(run3.mounts[0].push?.remotePushed, true);
      const sha3 = git(["rev-parse", "refs/heads/graft/reconcile/kit"], bareOrigin);
      assert.notEqual(sha3, sha1);
      const remoteContent = git(["show", "refs/heads/graft/reconcile/kit:shared/kit/alpha.ts"], bareOrigin);
      assert.match(remoteContent, /D = 44;/);
      assert.match(remoteContent, /E = 55;/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles diverged state: clean 3-way merge + push upstream, and stops with exit 2 on conflict", () => {
    const { root, bareOrigin, upstream, consumer } = createFixture();
    try {
      // Upstream changes line 1; consumer changes line 5 (non-overlapping -> clean 3-way merge!)
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 100;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream change line 1"], upstream);
      git(["push", "origin", "main"], upstream);

      const alphaPath = path.join(consumer, "src/vendor/kit/alpha.ts");
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("E = 5;", "E = 500;"), "utf8");

      const merged = reconcileMounts(consumer, { remote: true });
      assert.equal(merged.exitCode, 0);
      assert.equal(merged.changedLocal, true);
      assert.equal(merged.pushedUpstream, true);
      assert.equal(merged.mounts[0].action, "merged-and-pushed");
      assert.equal(merged.mounts[0].conflicts.length, 0);

      const mergedLocal = fs.readFileSync(alphaPath, "utf8");
      assert.match(mergedLocal, /A = 100;/);
      assert.match(mergedLocal, /E = 500;/);

      const pushedUpstreamContent = git(["show", "refs/heads/graft/reconcile/kit:shared/kit/alpha.ts"], bareOrigin);
      assert.match(pushedUpstreamContent, /A = 100;/);
      assert.match(pushedUpstreamContent, /E = 500;/);

      // Now simulate upstream merging that exact PR into main -> next reconcile converges to in-sync!
      git(["fetch", "origin", "graft/reconcile/kit"], upstream);
      git(["merge", "--ff-only", "FETCH_HEAD"], upstream);
      git(["push", "origin", "main"], upstream);

      const converged = reconcileMounts(consumer, { remote: true });
      assert.equal(converged.exitCode, 0);
      assert.equal(converged.changedLocal, true);
      assert.equal(converged.pushedUpstream, false);
      assert.equal(converged.mounts[0].action, "pulled");
      assert.equal(converged.mounts[0].finalState, "in-sync");
      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync");

      // Now create a TRUE conflict (same line edited on both sides)
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 100;", "export const B = 999;", "export const C = 3;", "export const D = 4;", "export const E = 500;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream conflict B"], upstream);
      git(["push", "origin", "main"], upstream);

      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("B = 2;", "B = 777;"), "utf8");

      const conflicted = reconcileMounts(consumer, { remote: true });
      assert.equal(conflicted.ok, false);
      assert.equal(conflicted.exitCode, 2);
      assert.equal(conflicted.hasConflicts, true);
      assert.equal(conflicted.pushedUpstream, false);
      assert.equal(conflicted.mounts[0].action, "conflict");
      assert.deepEqual(conflicted.mounts[0].conflicts, ["alpha.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("exposes CLI `graft reconcile --json` with deterministic exit codes 0, 2, and 3", () => {
    const { root, upstream, consumer } = createFixture();
    try {
      const okOut = execFileSync(process.execPath, [BIN, "reconcile", "--json"], {
        cwd: consumer,
        encoding: "utf8",
      });
      const okJson = JSON.parse(okOut);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.exitCode, 0);
      assert.equal(okJson.mounts[0].action, "noop");

      // Trigger verify failure -> exit code 3
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 42;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "bump A to 42"], upstream);
      git(["push", "origin", "main"], upstream);

      let errStatus = null;
      let errStdout = "";
      try {
        execFileSync(process.execPath, [BIN, "reconcile", "--verify", "node -e 'process.exit(1)'", "--json"], {
          cwd: consumer,
          encoding: "utf8",
        });
      } catch (err) {
        errStatus = err.status;
        errStdout = err.stdout;
      }
      assert.equal(errStatus, 3);
      const parsed3 = JSON.parse(errStdout);
      assert.equal(parsed3.exitCode, 3);
      assert.equal(parsed3.verification.ok, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
