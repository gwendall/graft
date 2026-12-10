import "./_isolate-env.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { addMount, pullMount, pushMount, reconcileMounts, checkMounts } from "../src/index.js";

process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

import { GRAFT_BIN as BIN } from "./_bin.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string, { bare = false }: { bare?: boolean } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) {
    git(["init", "--bare", "-b", "main"], dir);
    return;
  }
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Graft Test"], dir);
  git(["config", "user.email", "test@graft.local"], dir);
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function createFixture(addOpts = {}) {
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
  writeFile(
    path.join(upstream, "shared/kit/theme.ts"),
    ['export const BRAND = "default";', "export const SPACING = 4;", "export const FONT = 'Inter';", "export const RADIUS = 8;"].join("\n") + "\n",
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
    repo: pathToFileURL(bareOrigin).href,
    from: "shared/kit",
    to: "src/vendor/kit",
    ref: "main",
    ...addOpts,
  });

  return { root, bareOrigin, upstream, consumer };
}

describe("graft reconcile (autonomous bidirectional reconciliation)", () => {
  it("reports noop when in-sync, pulls when behind, and runs optional --verify (cross-OS)", () => {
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

      // Real pull + passing verification (double-quoted for Windows cmd.exe compatibility!)
      const pulled = reconcileMounts(consumer, { verify: 'node -e "process.exit(0)"' });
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

      const failVerify = reconcileMounts(consumer, { verify: 'node -e "console.error(123); process.exit(1)"' });
      assert.equal(failVerify.ok, false);
      assert.equal(failVerify.exitCode, 3);
      assert.equal(failVerify.changedLocal, true);
      assert.equal(failVerify.verification?.ok, false);
      assert.match(failVerify.verification?.output || "", /123/);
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

  it("exposes CLI `graft reconcile --json`, `pull --json`, and `push --json` with deterministic exit codes", () => {
    const { root, upstream, consumer } = createFixture();
    try {
      const cliEnv = { ...process.env, GRAFT_ALLOW_FILE_REMOTE: "1" };
      const okOut = execFileSync(process.execPath, [BIN, "reconcile", "--json"], {
        cwd: consumer,
        encoding: "utf8",
        env: cliEnv,
      });
      const okJson = JSON.parse(okOut);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.exitCode, 0);
      assert.equal(okJson.mounts[0].action, "noop");

      const pullJson = JSON.parse(
        execFileSync(process.execPath, [BIN, "pull", "--json"], { cwd: consumer, encoding: "utf8", env: cliEnv }),
      );
      assert.equal(pullJson[0].name, "kit");

      const pushJson = JSON.parse(
        execFileSync(process.execPath, [BIN, "push", "--dry-run", "--json"], { cwd: consumer, encoding: "utf8", env: cliEnv }),
      );
      assert.equal(pushJson[0].name, "kit");

      // Trigger verify failure -> exit code 3 (double-quoted command works on both POSIX & Windows!)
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
        execFileSync(process.execPath, [BIN, "reconcile", "--verify", 'node -e "process.exit(1)"', "--json"], {
          cwd: consumer,
          encoding: "utf8",
          env: cliEnv,
        });
      } catch (err) {
        const e = err as { status?: number; stdout?: string };
        errStatus = e.status ?? null;
        errStdout = String(e.stdout ?? "");
      }
      assert.equal(errStatus, 3);
      const parsed3 = JSON.parse(errStdout);
      assert.equal(parsed3.exitCode, 3);
      assert.equal(parsed3.verification.ok, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("adversarial P0/P1: gates --verify BEFORE remote push on both diverged and local-edits", () => {
    const { root, bareOrigin, upstream, consumer } = createFixture();
    try {
      const alphaPath = path.join(consumer, "src/vendor/kit/alpha.ts");
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("E = 5;", "E = 999;"), "utf8");

      // local-edits + failing verify -> exit 3 AND NOTHING pushed to bareOrigin!
      const resLocal = reconcileMounts(consumer, { remote: true, verify: 'node -e "process.exit(1)"' });
      assert.equal(resLocal.exitCode, 3);
      assert.equal(resLocal.pushedUpstream, false);
      assert.equal(resLocal.verification?.ok, false);
      assert.throws(() => git(["rev-parse", "refs/heads/graft/reconcile/kit"], bareOrigin));

      // diverged + failing verify -> pulls locally, runs verify, aborts push!
      writeFile(
        path.join(upstream, "shared/kit/alpha.ts"),
        ["export const A = 99;", "export const B = 2;", "export const C = 3;", "export const D = 4;", "export const E = 5;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream A=99"], upstream);
      git(["push", "origin", "main"], upstream);

      const resDiv = reconcileMounts(consumer, { remote: true, verify: 'node -e "process.exit(1)"' });
      assert.equal(resDiv.exitCode, 3);
      assert.equal(resDiv.pushedUpstream, false);
      assert.throws(() => git(["rev-parse", "refs/heads/graft/reconcile/kit"], bareOrigin));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("adversarial P0/P1: blocks committed manifest local redirect, consumer .gitignore leaks, silent deletions, protected force-push, and tag collisions", () => {
    const { root, bareOrigin, upstream, consumer } = createFixture();
    try {
      // 1. Committed graft.json `local` redirect is rejected unless GRAFT_ALLOW_MANIFEST_LOCAL=1
      const secretDir = path.join(root, "outside-secret");
      writeFile(path.join(secretDir, "db.sql"), "SECRET_DB_DUMP\n");
      const manifestPath = path.join(consumer, "graft.json");
      const origManifest = fs.readFileSync(manifestPath, "utf8");
      const tampered = JSON.parse(origManifest);
      tampered.mounts.kit.local = secretDir;
      fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));
      assert.throws(() => pullMount(consumer, "kit"), /Unsafe manifest "local" redirect/);
      assert.throws(() => checkMounts(consumer), /Unsafe manifest "local" redirect/);
      fs.writeFileSync(manifestPath, origManifest);

      // 2. Consumer .gitignore blocks secret leaks upstream
      writeFile(path.join(consumer, ".gitignore"), "*.local.secret\n");
      writeFile(path.join(consumer, "src/vendor/kit/prod.local.secret"), "API_KEY=123\n");
      assert.throws(
        () => pushMount(consumer, "kit", { branch: "graft/leak", commitMessage: "leak", remote: true }),
        /ignored by consumer \.gitignore/,
      );
      fs.unlinkSync(path.join(consumer, "src/vendor/kit/prod.local.secret"));

      // 3. Silent deletion guard in reconcile (refuses both partial and full wipe unless --allow-deletes)
      fs.unlinkSync(path.join(consumer, "src/vendor/kit/alpha.ts"));
      const partialDel = reconcileMounts(consumer, { remote: true });
      assert.equal(partialDel.pushedUpstream, false);
      assert.equal(partialDel.mounts[0].action, "skipped");
      assert.match(partialDel.mounts[0].reason || "", /--allow-deletes/);

      fs.unlinkSync(path.join(consumer, "src/vendor/kit/theme.ts"));
      const fullWipe = reconcileMounts(consumer, { remote: true });
      assert.equal(fullWipe.exitCode, 1);
      assert.equal(fullWipe.pushedUpstream, false);
      assert.equal(fullWipe.mounts[0].action, "error");

      // Restore files
      pullMount(consumer, "kit", { force: true });

      // 4. Protected branch --force-push & tag-name collision refused
      const alphaPath = path.join(consumer, "src/vendor/kit/alpha.ts");
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("E = 5;", "E = 77;"), "utf8");
      assert.throws(
        () => pushMount(consumer, "kit", { branch: "main", commitMessage: "evil", remote: true, forcePush: true }),
        /Refusing to --force-push protected or tracked branch/,
      );

      git(["tag", "v2.0.0"], upstream);
      git(["push", "origin", "v2.0.0"], upstream);
      assert.throws(
        () => pushMount(consumer, "kit", { branch: "v2.0.0", commitMessage: "collide", remote: true }),
        /Git tag with the same name already exists/,
      );

      // 5. Invalid mount names rejected at addMount time (`..`, `.lock`)
      assert.throws(
        () => addMount(consumer, { name: "bad..name", repo: pathToFileURL(bareOrigin).href, from: "shared/kit", to: "src/v/b1" }),
        /Invalid mount name/,
      );
      assert.throws(
        () => addMount(consumer, { name: "bad.lock", repo: pathToFileURL(bareOrigin).href, from: "shared/kit", to: "src/v/b2" }),
        /Invalid mount name/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports intentional consumer forks (`forked`, `mode: pull`, and `exclude` release) + immutable pin + modify/delete conflict guards", () => {
    const { root, bareOrigin, upstream, consumer } = createFixture({
      forked: ["theme.ts"],
    });
    try {
      // Consumer customizes forked `theme.ts` with brand colors
      const themePath = path.join(consumer, "src/vendor/kit/theme.ts");
      fs.writeFileSync(themePath, fs.readFileSync(themePath, "utf8").replace('"default"', '"santa-red"'), "utf8");

      // Check reports in-sync (exit 0) and lists localForked!
      const chk = checkMounts(consumer, { fetchRemote: true })[0];
      assert.equal(chk.state, "in-sync");
      assert.deepEqual(chk.localForked, ["theme.ts"]);

      // Reconcile does NOT push private brand fork upstream!
      const rec = reconcileMounts(consumer, { remote: true });
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.pushedUpstream, false);
      assert.equal(rec.mounts[0].action, "noop");

      // Upstream updates RADIUS in theme.ts -> pull STILL 3-way merges upstream bugfix while keeping "santa-red"!
      writeFile(
        path.join(upstream, "shared/kit/theme.ts"),
        ['export const BRAND = "default";', "export const SPACING = 4;", "export const FONT = 'Inter';", "export const RADIUS = 16;"].join("\n") + "\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "upstream radius 16"], upstream);
      git(["push", "origin", "main"], upstream);

      const recAfterUp = reconcileMounts(consumer, { remote: true });
      assert.equal(recAfterUp.exitCode, 0);
      assert.equal(recAfterUp.changedLocal, true);
      assert.equal(recAfterUp.pushedUpstream, false);
      const mergedTheme = fs.readFileSync(themePath, "utf8");
      assert.match(mergedTheme, /"santa-red"/);
      assert.match(mergedTheme, /RADIUS = 16;/);
      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync");

      // Adding an already-synced file (`alpha.ts`) to `exclude` releases it cleanly without infinite `upstreamDeleted` loop!
      const manifestPath = path.join(consumer, "graft.json");
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      m.mounts.kit.exclude = ["alpha.ts"];
      fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2));
      pullMount(consumer, "kit");
      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync");
      assert.ok(fs.existsSync(path.join(consumer, "src/vendor/kit/alpha.ts")));

      // Pull-only mount (`mode: "pull"`) refuses push & skips upstream push in reconcile
      const m2 = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      m2.mounts.kit.mode = "pull";
      m2.mounts.kit.exclude = [];
      m2.mounts.kit.forked = [];
      fs.writeFileSync(manifestPath, JSON.stringify(m2, null, 2));
      pullMount(consumer, "kit", { force: true });
      const alphaPath = path.join(consumer, "src/vendor/kit/alpha.ts");
      fs.writeFileSync(alphaPath, fs.readFileSync(alphaPath, "utf8").replace("E = 5;", "E = 88;"), "utf8");
      assert.throws(() => pushMount(consumer, "kit", { branch: "graft/x", commitMessage: "x" }), /pull-only/);
      const recPullOnly = reconcileMounts(consumer, { remote: true });
      assert.equal(recPullOnly.pushedUpstream, false);
      assert.equal(recPullOnly.mounts[0].action, "skipped");

      // Immutable SHA pin refuses pushing stale-base PR branch in reconcile
      const pinnedSha = git(["rev-parse", "HEAD"], upstream);
      const m3 = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      delete m3.mounts.kit.mode;
      m3.mounts.kit.ref = pinnedSha;
      fs.writeFileSync(manifestPath, JSON.stringify(m3, null, 2));
      const recPinned = reconcileMounts(consumer, { remote: true });
      assert.equal(recPinned.pushedUpstream, false);
      assert.equal(recPinned.mounts[0].action, "skipped");
      assert.match(recPinned.mounts[0].reason || "", /immutable ref/);

      // Modify/delete conflict in reconcile returns exitCode 2 (NOT exit 0!)
      const m4 = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      m4.mounts.kit.ref = "main";
      fs.writeFileSync(manifestPath, JSON.stringify(m4, null, 2));
      git(["rm", "shared/kit/alpha.ts"], upstream);
      git(["commit", "-m", "upstream deletes alpha"], upstream);
      git(["push", "origin", "main"], upstream);

      const recModDel = reconcileMounts(consumer, { remote: true });
      assert.equal(recModDel.ok, false);
      assert.equal(recModDel.exitCode, 2);
      assert.equal(recModDel.hasConflicts, true);
      assert.equal(recModDel.mounts[0].action, "conflict");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
