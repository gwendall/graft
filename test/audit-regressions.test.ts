import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  addMount,
  checkMounts,
  doctorMounts,
  linkRepo,
  pullMount,
  pushMount,
  readManifest,
  removeMount,
  stampProvenanceHeader,
  stripProvenanceHeader,
  unlinkRepo,
  watchMounts,
  withCacheLock,
  type WatchEvent,
} from "../src/index.js";
import { threeWayMerge } from "../src/git.js";
import { hashCanonicalBuffer } from "../src/provenance.js";

process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

import { GRAFT_BIN as BIN_PATH, REPO_ROOT } from "./_bin.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", branch], dir);
  git(["config", "user.email", "audit@example.com"], dir);
  git(["config", "user.name", "Audit Test"], dir);
}

function cli(args: string[], { cwd, env = {} }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("blind-audit P0 regressions", () => {
  it("P0-1: uncommitted graft push never advances graft.json or causes subsequent pull to revert consumer work", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p01-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "src/b.sql"), "SELECT 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "shared", repo: "acme/up", local: "../up", from: "src", to: "vendor/shared" });

      // Consumer modifies a.ts, adds new.ts, deletes b.sql
      const aPath = path.join(consumer, "vendor/shared/a.ts");
      fs.writeFileSync(aPath, fs.readFileSync(aPath, "utf8").replace("A = 1", "A = 99"));
      fs.writeFileSync(path.join(consumer, "vendor/shared/new.ts"), "export const NEW = true;\n");
      fs.unlinkSync(path.join(consumer, "vendor/shared/b.sql"));

      // Push WITHOUT --commit (writes uncommitted files to upstream working tree)
      const pushed = pushMount(consumer, "shared");
      assert.equal(pushed[0].committed, false);
      assert.ok(fs.readFileSync(path.join(up, "src/a.ts"), "utf8").includes("A = 99"));
      assert.ok(fs.existsSync(path.join(up, "src/new.ts")));
      assert.ok(!fs.existsSync(path.join(up, "src/b.sql")));

      // Check still reports local-edits (not inverted behind!) and pull MUST NOT revert consumer files!
      assert.equal(checkMounts(consumer)[0].state, "local-edits");
      pullMount(consumer, "shared");
      assert.ok(fs.readFileSync(aPath, "utf8").includes("A = 99"));
      assert.ok(fs.existsSync(path.join(consumer, "vendor/shared/new.ts")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P0-2: failed graft add rolls back graft.json and .graft.local.json; broken mounts never report in-sync", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p02-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      assert.throws(
        () => addMount(consumer, { name: "bad", repo: "acme/up", local: "../up", from: "does-not-exist", to: "vendor/bad" }),
        /Source folder does not exist/,
      );
      assert.equal(fs.existsSync(path.join(consumer, "graft.json")), false);
      assert.equal(fs.existsSync(path.join(consumer, ".graft.local.json")), false);

      // Manually corrupt manifest with uninitialized mount -> check & doctor must flag broken, NOT in-sync
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: { zombie: { repo: "acme/up", from: "src", to: "vendor/missing", ref: "main", header: true, files: {} } },
        }),
      );
      const report = checkMounts(consumer);
      assert.equal(report[0].state, "broken");
      const doc = doctorMounts(consumer);
      assert.equal(doc.ok, false);
      assert.ok(doc.errors.some((e) => e.includes("broken")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P0-3: unresolved 3-way conflict markers block push, report conflicted in check, and keep pull exiting 2 until resolved", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p03-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const X = 'base';\n");
      git(["add", "."], up);
      git(["commit", "-m", "base"], up);

      addMount(consumer, { name: "mod", repo: "acme/up", local: "../up", from: "src", to: "vendor/mod" });
      const dst = path.join(consumer, "vendor/mod/a.ts");
      fs.writeFileSync(dst, fs.readFileSync(dst, "utf8").replace("base", "local-val"));
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const X = 'upstream-val';\n");
      git(["add", "."], up);
      git(["commit", "-m", "up change"], up);

      // First pull triggers conflict
      const p1 = pullMount(consumer, "mod");
      assert.deepEqual(p1[0].conflicts, ["a.ts"]);

      // Check reports conflicted
      const chk = checkMounts(consumer);
      assert.equal(chk[0].state, "conflicted");
      assert.deepEqual(chk[0].localConflicted, ["a.ts"]);

      // Second pull while markers remain MUST still report conflict (exit 2 on CLI!)
      const p2 = cli(["pull", "mod"], { cwd: consumer });
      assert.equal(p2.status, 2);

      // Push MUST refuse to push conflict markers upstream
      assert.throws(
        () => pushMount(consumer, "mod", { branch: "graft/oops", commitMessage: "oops" }),
        /unresolved merge conflict markers/i,
      );

      // Resolve markers manually -> check becomes local-edits and push succeeds cleanly
      fs.writeFileSync(dst, "export const X = 'resolved';\n");
      assert.equal(checkMounts(consumer)[0].state, "local-edits");
      const pushed = pushMount(consumer, "mod", { branch: "graft/resolved", commitMessage: "fix: resolved" });
      assert.deepEqual(pushed[0].pushed, ["a.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P0-4: invoking CLI from a nested subdirectory automatically discovers the root graft.json", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p04-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      const nested = path.join(consumer, "apps/mobile/src/deep");
      fs.mkdirSync(nested, { recursive: true });

      const statusRes = cli(["status", "--json"], { cwd: nested });
      assert.equal(statusRes.status, 0);
      const parsed = JSON.parse(statusRes.stdout);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].name, "ui");
      assert.equal(parsed[0].state, "in-sync");

      const docRes = cli(["doctor", "--json"], { cwd: nested });
      assert.equal(docRes.status, 0);
      assert.equal(JSON.parse(docRes.stdout).mounts.length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit P1 & P2 regressions", () => {
  it("P1-1: CLI rejects typoed flags and missing flag values with exit 1", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p11-"));
    try {
      const r1 = cli(["add", "ui", "--rep", "acme/ui", "--from", "src", "--to", "v/ui"], { cwd: root });
      assert.equal(r1.status, 1);
      assert.match(r1.stderr, /Unknown option "--rep"/);

      const r2 = cli(["add", "ui", "--repo", "--from", "src", "--to", "v/ui"], { cwd: root });
      assert.equal(r2.status, 1);
      assert.match(r2.stderr, /Option --repo requires a value/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P1-2 & P1-7: auto-detects master default branch (local & remote), supports --from ., and gives accurate 0-commit errors", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p12-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      // Bare remote with default branch `master`
      const bare = path.join(root, "master-remote.git");
      const work = path.join(root, "work");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "master"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work, "master");
      git(["remote", "add", "origin", bareUrl], work);
      fs.writeFileSync(path.join(work, "root-file.ts"), "export const ROOT = true;\n");
      git(["add", "."], work);
      git(["commit", "-m", "master init"], work);
      git(["push", "-u", "origin", "master"], work);

      // Consumer adds whole repo (`--from .`) WITHOUT specifying `--ref` -> auto-detects `master`!
      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);
      const added = addMount(consumer, { name: "whole", repo: bareUrl, from: ".", to: "vendor/whole" });
      assert.deepEqual(added[0].updated, ["root-file.ts"]);
      assert.equal(readManifest(consumer).mounts.whole.ref, "master");
      const text = fs.readFileSync(path.join(consumer, "vendor/whole/root-file.ts"), "utf8");
      assert.ok(text.includes(`@graft-source ${bareUrl}:root-file.ts@`));

      // Empty 0-commit repo gives accurate error (no "null", no false "uncommitted changes")
      const emptyUp = path.join(root, "empty-up");
      initGitRepo(emptyUp);
      assert.throws(
        () => addMount(consumer, { name: "e", repo: "acme/empty", local: "../empty-up", from: ".", to: "vendor/e" }),
        /has no commits yet/,
      );
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P1-3, P1-4, P1-5, P1-8: poll dedup, follow-up PR branch stacking, non-Git guard, and duplicate add guard", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p14-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    let handle = null;
    try {
      const bare = path.join(root, "up.git");
      const work = path.join(root, "work");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], work);
      git(["commit", "-m", "init"], work);
      git(["push", "-u", "origin", "main"], work);

      initGitRepo(consumer);
      addMount(consumer, { name: "ui", repo: bareUrl, from: "src", to: "vendor/ui" });

      // Duplicate add without --force must fail
      assert.throws(
        () => addMount(consumer, { name: "ui", repo: bareUrl, from: "src", to: "vendor/ui" }),
        /already exists/,
      );

      // Two follow-up remote pushes to the SAME PR branch must stack cleanly (no non-fast-forward!)
      const dst = path.join(consumer, "vendor/ui/a.ts");
      fs.writeFileSync(dst, fs.readFileSync(dst, "utf8").replace("A = 1", "A = 2"));
      pushMount(consumer, { mountName: "ui", branch: "graft/pr-stack", commitMessage: "fix 1", remote: true });

      fs.writeFileSync(dst, fs.readFileSync(dst, "utf8").replace("A = 2", "A = 3"));
      pushMount(consumer, { mountName: "ui", branch: "graft/pr-stack", commitMessage: "fix 2", remote: true });

      const logSubjects = git(["log", "--format=%s", "graft/pr-stack"], bare).split("\n");
      assert.equal(logSubjects[0], "fix 2");
      assert.equal(logSubjects[1], "fix 1");

      // Non-Git plain upstream rejects --branch/--commit
      const plainUp = path.join(root, "plain-up");
      fs.mkdirSync(path.join(plainUp, "src"), { recursive: true });
      fs.writeFileSync(path.join(plainUp, "src/p.ts"), "export const P = 1;\n");
      addMount(consumer, { name: "plain", repo: "plain", local: "../plain-up", from: "src", to: "vendor/plain" });
      fs.writeFileSync(path.join(consumer, "vendor/plain/p.ts"), "export const P = 2;\n");
      assert.throws(
        () => pushMount(consumer, "plain", { branch: "nope", commitMessage: "nope" }),
        /not a Git repository/,
      );

      // Watch --poll deduplicates skipped-dirty warnings across multiple ticks
      const skipped: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "plain",
        pollIntervalMs: 60,
        onEvent: (ev) => {
          if (ev.type === "skipped-dirty") skipped.push(ev);
        },
      });
      fs.writeFileSync(path.join(plainUp, "src/p.ts"), "export const P = 99;\n");
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;
      assert.equal(skipped.length, 1);

      // Re-adding over pre-existing differing file after remove throws unless --force
      removeMount(consumer, "plain", { deleteFiles: false });
      assert.throws(
        () => addMount(consumer, { name: "plain", repo: "plain", local: "../plain-up", from: "src", to: "vendor/plain" }),
        /already exists with different local content/,
      );
      addMount(consumer, { name: "plain", repo: "plain", local: "../plain-up", from: "src", to: "vendor/plain", force: true });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/plain/p.ts"), "utf8").includes("P = 99"));
    } finally {
      handle?.close();
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P2: stamps SQL/Prisma/GraphQL/JSONC/Vue/Svelte, warns on non-slug graft link, and prints friendly empty-dir status", () => {
    const meta = { repo: "acme/kit", sourceRelPath: "src/file", commit: "1234567890" };
    const sql = "SELECT * FROM users;\n";
    const sSql = stampProvenanceHeader(sql, "schema.sql", meta);
    assert.ok(sSql.startsWith("-- @graft-source "));
    assert.equal(stripProvenanceHeader(sSql, "schema.sql"), sql);

    const gql = "type Query { ok: Boolean }\n";
    const sGql = stampProvenanceHeader(gql, "api.graphql", meta);
    assert.ok(sGql.startsWith("# @graft-source "));
    assert.equal(stripProvenanceHeader(sGql, "api.graphql"), gql);

    const prisma = "model User { id Int @id }\n";
    const sPrisma = stampProvenanceHeader(prisma, "schema.prisma", meta);
    assert.ok(sPrisma.startsWith("// @graft-source "));
    assert.equal(stripProvenanceHeader(sPrisma, "schema.prisma"), prisma);

    const vue = "<template><div /></template>\n";
    const sVue = stampProvenanceHeader(vue, "App.vue", meta);
    assert.ok(sVue.startsWith("<!-- @graft-source "));
    assert.equal(stripProvenanceHeader(sVue, "App.vue"), vue);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-p2-"));
    const prevCfg = process.env.GRAFT_CONFIG_DIR;
    process.env.GRAFT_CONFIG_DIR = path.join(root, "cfg");
    try {
      const targetDir = path.join(root, "some-repo");
      fs.mkdirSync(targetDir, { recursive: true });
      const res = linkRepo("ui", targetDir, { cwd: root });
      assert.ok(res.warning && res.warning.includes("repo slug"));

      const statusEmpty = cli(["status"], { cwd: root });
      assert.equal(statusEmpty.status, 0);
      assert.match(statusEmpty.stdout, /No graft\.json found/);
    } finally {
      if (prevCfg === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 2 regressions", () => {
  it("R2-P0-1 & R2-P0-2: handles case-only renames (Foo.ts -> foo.ts) and File <-> Dir replacements without data loss or crashes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r2p01-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg/bar"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/Foo.ts"), "export const F = 1;\n");
      fs.writeFileSync(path.join(up, "pkg/foo"), "plain file\n");
      fs.writeFileSync(path.join(up, "pkg/bar/index.ts"), "export const B = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "initial"], up);

      addMount(consumer, { name: "cs", repo: "acme/up", local: "../up", from: "pkg", to: "src/cs" });
      assert.equal(checkMounts(consumer)[0].state, "in-sync");

      // Case-only rename + File->Dir + Dir->File all in one upstream commit!
      git(["mv", "pkg/Foo.ts", "pkg/foo.ts"], up);
      fs.unlinkSync(path.join(up, "pkg/foo"));
      fs.mkdirSync(path.join(up, "pkg/foo"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/foo/index.ts"), "export const NEW_DIR = true;\n");
      fs.rmSync(path.join(up, "pkg/bar"), { recursive: true, force: true });
      fs.writeFileSync(path.join(up, "pkg/bar"), "now a regular file\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "case rename + file/dir swaps"], up);

      const pulled = pullMount(consumer, "cs");
      assert.deepEqual(pulled[0].conflicts, []);
      assert.ok(fs.existsSync(path.join(consumer, "src/cs/foo.ts")));
      assert.ok(fs.readFileSync(path.join(consumer, "src/cs/foo.ts"), "utf8").includes("F = 1"));
      assert.ok(fs.readFileSync(path.join(consumer, "src/cs/foo/index.ts"), "utf8").includes("NEW_DIR = true"));
      assert.ok(fs.lstatSync(path.join(consumer, "src/cs/bar")).isFile());
      assert.equal(checkMounts(consumer)[0].state, "in-sync");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R2-P0-3: watch --poll pauses safely if upstream folder temporarily vanishes without wiping consumer files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r2p03-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/init.ts"), "export const OK = true;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "pkg", to: "src/ui" });

      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "ui",
        pollIntervalMs: 60,
        onEvent: (ev) => events.push(ev),
      });

      // Upstream pkg folder temporarily vanishes!
      fs.rmSync(path.join(up, "pkg"), { recursive: true, force: true });
      await new Promise((r) => setTimeout(r, 200));

      // Consumer file MUST still exist and source-missing emitted once!
      assert.ok(fs.existsSync(path.join(consumer, "src/ui/init.ts")));
      assert.equal(events.filter((e) => e.type === "source-missing").length, 1);

      // Upstream pkg folder returns with an update -> watch resumes cleanly!
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/init.ts"), "export const OK = 'restored';\n");
      await new Promise((r) => setTimeout(r, 200));
      handle.close();
      handle = null;

      assert.equal(events.filter((e) => e.type === "source-restored").length, 1);
      assert.ok(fs.readFileSync(path.join(consumer, "src/ui/init.ts"), "utf8").includes("restored"));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R2-P0-4, R2-P0-5 & P2-1/2/3: rejects malformed JSON (never wipes links), prototype keys, and invalid mount names", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r2p04-"));
    const prevCfg = process.env.GRAFT_CONFIG_DIR;
    process.env.GRAFT_CONFIG_DIR = path.join(root, "cfg");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const A = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // Malformed links.json must throw and NOT get wiped by linkRepo
      fs.mkdirSync(process.env.GRAFT_CONFIG_DIR, { recursive: true });
      const linksFp = path.join(process.env.GRAFT_CONFIG_DIR, "links.json");
      fs.writeFileSync(linksFp, '{ "version": 1, "repos": { "a/b": "/x", } }');
      assert.throws(() => linkRepo("acme/up", up, { cwd: consumer }), /Failed to parse.*links\.json/);
      assert.ok(fs.readFileSync(linksFp, "utf8").includes('"a/b"'));
      fs.unlinkSync(linksFp);

      // Malformed & invalid-shape graft.json
      fs.writeFileSync(path.join(consumer, "graft.json"), "{ bad json");
      assert.throws(() => readManifest(consumer), /Failed to parse.*graft\.json/);
      fs.writeFileSync(path.join(consumer, "graft.json"), '{"version":1,"mounts":null}');
      assert.throws(() => readManifest(consumer), /Invalid.*graft\.json/);
      fs.writeFileSync(path.join(consumer, "graft.json"), '{"version":1,"mounts":[]}');
      assert.throws(() => readManifest(consumer), /Invalid.*graft\.json/);
      fs.unlinkSync(path.join(consumer, "graft.json"));

      // Invalid mount names & prototype keys rejected everywhere
      for (const badName of ["__proto__", "constructor", "toString", "../evil", "a/b", "has space"]) {
        assert.throws(
          () => addMount(consumer, { name: badName, repo: "acme/up", local: "../up", from: "pkg", to: "src/x" }),
          /Invalid mount name/,
        );
      }
      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "pkg", to: "src/ui" });
      assert.throws(() => checkMounts(consumer, { mountName: "toString" }), /not found/);
      assert.throws(() => pullMount(consumer, "constructor"), /not found/);
      assert.throws(() => removeMount(consumer, "toString"), /not found/);
    } finally {
      if (prevCfg === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R2-P1-1, P1-2, P1-3, P1-4, P1-5: nested relative --local/link, 100%-excluded folder, bad --local fail, upstream dirty guard, checked-out branch push", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r2p1-"));
    const cfgDir = path.join(root, "cfg");
    try {
      const up = path.join(root, "upstream_rel");
      const consumer = path.join(root, "consumer_rel");
      const nested = path.join(consumer, "apps/mobile");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.mkdirSync(path.join(up, "only_tests"), { recursive: true });
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/x.ts"), "export const X = 1;\n");
      fs.writeFileSync(path.join(up, "only_tests/a.test.ts"), "// test\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // P1-1: Relative `--local ../../../upstream_rel` from nested subdir works!
      const addRes = cli(
        ["add", "rel", "--repo", "acme/rel", "--local", "../../../upstream_rel", "--from", "pkg", "--to", "src/rel"],
        { cwd: nested, env: { GRAFT_CONFIG_DIR: cfgDir } },
      );
      assert.equal(addRes.status, 0, addRes.stderr);
      assert.ok(fs.existsSync(path.join(consumer, "src/rel/x.ts")));

      // P1-1: Relative `graft link` from nested subdir works!
      const linkRes = cli(["link", "acme/rel", "../../../upstream_rel"], {
        cwd: nested,
        env: { GRAFT_CONFIG_DIR: cfgDir },
      });
      assert.equal(linkRes.status, 0, linkRes.stderr);

      // P1-2: 100%-excluded folder is valid and reports `in-sync` in check & doctor!
      addMount(consumer, {
        name: "excl",
        repo: "acme/rel",
        local: "../upstream_rel",
        from: "only_tests",
        to: "src/excl",
        exclude: ["**/*.test.*"],
      });
      assert.equal(checkMounts(consumer, { mountName: "excl" })[0].state, "in-sync");
      assert.equal(doctorMounts(consumer).ok, true);

      // P1-3: Explicit `--local /nonexistent` fails loudly with exit 1!
      const badLocal = cli(["check", "--local", "/definitely/does/not/exist"], { cwd: consumer });
      assert.equal(badLocal.status, 1);
      assert.match(badLocal.stderr, /does not exist/);

      // P1-4: Direct `graft push` refuses to overwrite uncommitted WIP in local upstream without `--force`!
      const dstX = path.join(consumer, "src/rel/x.ts");
      fs.writeFileSync(dstX, fs.readFileSync(dstX, "utf8").replace("X = 1", "X = 2"));
      fs.writeFileSync(path.join(up, "pkg/x.ts"), "export const X = 'UPSTREAM_WIP';\n");
      assert.throws(() => pushMount(consumer, "rel"), /uncommitted changes/);

      // Clean upstream WIP -> P1-5: `graft push --branch main --commit "..."` when `main` is checked out succeeds!
      git(["checkout", "--", "pkg/x.ts"], up);
      const pushedMain = pushMount(consumer, "rel", { branch: "main", commitMessage: "fix: direct to main" });
      assert.deepEqual(pushedMain[0].pushed, ["x.ts"]);
      assert.equal(checkMounts(consumer, { mountName: "rel" })[0].state, "in-sync");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 3 regressions & permanent baselines", () => {
  it("R3-P0-1: stale-consumer graft push refuses to clobber newer upstream edits on the same file unless --force", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r3p01-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "pkg/b.ts"), "export const b = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(consumer, { name: "lib", repo: "acme/up", local: "../up", from: "pkg", to: "vendor/lib" });

      // Upstream advances a.ts to v2
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 999;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v2 upstream"], up);

      // Stale consumer edits a.ts and tries to push -> MUST be refused!
      const dstA = path.join(consumer, "vendor/lib/a.ts");
      fs.writeFileSync(dstA, fs.readFileSync(dstA, "utf8").replace("a = 1", "a = 2"));
      assert.throws(
        () => pushMount(consumer, "lib", { branch: "graft/stale", commitMessage: "stale fix" }),
        /upstream has newer changes in a\.ts/,
      );

      // Editing disjoint b.ts still pushes cleanly even when a.ts moved upstream!
      const dstB = path.join(consumer, "vendor/lib/b.ts");
      fs.writeFileSync(dstA, fs.readFileSync(dstA, "utf8").replace("a = 2", "a = 1"));
      fs.writeFileSync(dstB, fs.readFileSync(dstB, "utf8").replace("b = 1", "b = 2"));
      const ok = pushMount(consumer, "lib", { branch: "graft/disjoint-b", commitMessage: "fix b" });
      assert.deepEqual(ok[0].pushed, ["b.ts"]);
      assert.ok(git(["show", "graft/disjoint-b:pkg/a.ts"], up).includes("a = 999"));
      assert.ok(git(["show", "graft/disjoint-b:pkg/b.ts"], up).includes("b = 2"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R3-P0-2: narrowing exclude/include filters in graft.json never deletes excluded files upstream", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r3p02-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src/routes/(marketing)"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/keep.ts"), "export const K = 1;\n");
      fs.writeFileSync(path.join(up, "src/routes/[id].tsx"), "export default function Id() {}\n");
      fs.writeFileSync(path.join(up, "src/routes/(marketing)/page.tsx"), "export default function Page() {}\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "pkg", repo: "acme/up", local: "../up", from: "src", to: "vendor/pkg" });

      // Add exclude: ["routes/**"] to graft.json
      const m = readManifest(consumer);
      m.mounts.pkg.exclude = ["routes/**"];
      fs.writeFileSync(path.join(consumer, "graft.json"), JSON.stringify(m, null, 2));

      // `check` must NOT report excluded routes as localMissing, and `push` must NOT delete them upstream!
      const chk = checkMounts(consumer);
      assert.deepEqual(chk[0].localMissing, []);
      const pushed = pushMount(consumer, "pkg", { branch: "graft/exclude-safe", commitMessage: "test" });
      assert.deepEqual(pushed[0].deleted, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R3-P0-3 & R3-P0-4: protects Markdown YAML frontmatter, Python PEP 263, React 'use client'/'use server', Jest pragmas, and Latin-1 non-UTF-8 bytes", () => {
    const meta = { repo: "acme/kit", sourceRelPath: "src/f", commit: "abcdef123456" };

    // Markdown YAML frontmatter stays on lines 1..3
    const md = "---\ntitle: Guide\n---\n# Hello\n";
    const sMd = stampProvenanceHeader(md, "guide.md", meta);
    assert.ok(sMd.startsWith("---\ntitle: Guide\n---\n<!-- @graft-source "));
    assert.equal(stripProvenanceHeader(sMd, "guide.md"), md);

    // Python PEP 263 stays on line 1-2 (with and without shebang)
    const py1 = "# -*- coding: utf-8 -*-\nx = 1\n";
    const sPy1 = stampProvenanceHeader(py1, "a.py", meta);
    assert.ok(sPy1.startsWith("# -*- coding: utf-8 -*-\n# @graft-source "));
    assert.equal(stripProvenanceHeader(sPy1, "a.py"), py1);

    const py2 = "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\nx = 1\n";
    const sPy2 = stampProvenanceHeader(py2, "b.py", meta);
    assert.ok(sPy2.startsWith("#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n# @graft-source "));
    assert.equal(stripProvenanceHeader(sPy2, "b.py"), py2);

    // React 'use client' & Jest docblock pragma stay above provenance header
    const rsc = "'use client';\nexport function Btn() { return null; }\n";
    const sRsc = stampProvenanceHeader(rsc, "Btn.tsx", meta);
    assert.ok(sRsc.startsWith("'use client';\n// @graft-source "));
    assert.equal(stripProvenanceHeader(sRsc, "Btn.tsx"), rsc);

    const jest = "/**\n * @jest-environment jsdom\n */\nexport const ok = true;\n";
    const sJest = stampProvenanceHeader(jest, "spec.ts", meta);
    assert.ok(sJest.startsWith("/**\n * @jest-environment jsdom\n */\n// @graft-source "));
    assert.equal(stripProvenanceHeader(sJest, "spec.ts"), jest);

    // Non-UTF-8 Latin-1 bytes preserved byte-for-byte without U+FFFD corruption
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r3latin1-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      const latin1Buf = Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a]); // "# café\n" in Latin-1
      fs.writeFileSync(path.join(up, "src/latin1.py"), latin1Buf);
      git(["add", "."], up);
      git(["commit", "-m", "latin1"], up);

      addMount(consumer, { name: "enc", repo: "acme/up", local: "../up", from: "src", to: "vendor/enc" });
      const outBuf = fs.readFileSync(path.join(consumer, "vendor/enc/latin1.py"));
      assert.deepEqual(outBuf, latin1Buf);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R3-P0-5, R3-P1-6, R3-P1-7, R3-P2-10: preserves +x through 3-way merge & push, reclaims dead-PID cache locks fast, flags modify/delete conflict, and reports conflict markers in graft.json", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r3misc-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "scripts"), { recursive: true });
      const shPath = path.join(up, "scripts/run.sh");
      fs.writeFileSync(shPath, "#!/usr/bin/env bash\nLINE1=1\nLINE2=2\nLINE3=3\nLINE4=4\n");
      if (process.platform !== "win32") fs.chmodSync(shPath, 0o755);
      fs.writeFileSync(path.join(up, "scripts/delmod.ts"), "export const D = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "scripts", repo: "acme/up", local: "../up", from: "scripts", to: "vendor/scripts" });

      // Disjoint edits to run.sh -> 3-way merge MUST preserve +x
      const cSh = path.join(consumer, "vendor/scripts/run.sh");
      fs.writeFileSync(cSh, fs.readFileSync(cSh, "utf8").replace("LINE1=1", "LINE1=10"));
      fs.writeFileSync(shPath, fs.readFileSync(shPath, "utf8").replace("LINE4=4", "LINE4=40"));
      // Modify/delete conflict: consumer deletes delmod.ts while upstream modifies it!
      fs.unlinkSync(path.join(consumer, "vendor/scripts/delmod.ts"));
      fs.writeFileSync(path.join(up, "scripts/delmod.ts"), "export const D = 2;\n");
      git(["add", "."], up);
      git(["commit", "-m", "update both"], up);

      const pulled = pullMount(consumer, "scripts");
      assert.deepEqual(pulled[0].merged, ["run.sh"]);
      assert.deepEqual(pulled[0].conflicts, ["delmod.ts"]);
      assert.equal(fs.existsSync(path.join(consumer, "vendor/scripts/delmod.ts")), false);
      if (process.platform !== "win32") {
        assert.ok((fs.statSync(cSh).mode & 0o111) !== 0, "run.sh must retain +x after 3-way merge");
      }

      // Restore delmod.ts and push to tracked ref -> run.sh must STILL retain +x after header restamp
      pullMount(consumer, "scripts", { force: true });
      fs.writeFileSync(cSh, fs.readFileSync(cSh, "utf8").replace("LINE1=1", "LINE1=99"));
      pushMount(consumer, "scripts", { commitMessage: "fix run.sh" });
      if (process.platform !== "win32") {
        assert.ok((fs.statSync(cSh).mode & 0o111) !== 0, "run.sh must retain +x after tracked-ref push");
      }

      // Dead-PID stale lock reclaimed quickly (<1s instead of 30s timeout)
      const lockDir = path.join(process.env.GRAFT_CACHE_DIR, "locks", "dead-pid-test.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "pid"), "999999\n");
      const past = new Date(Date.now() - 500);
      fs.utimesSync(lockDir, past, past);
      const t0 = Date.now();
      const reclaimed = withCacheLock("dead-pid-test", () => "ok", { timeoutMs: 2000, staleMs: 120_000 });
      assert.equal(reclaimed, "ok");
      assert.ok(Date.now() - t0 < 1000, "dead-PID lock should be reclaimed immediately");
      const bare = path.join(root, "bare.git");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "release/v2"], bare);
      const bareWork = path.join(root, "bw");
      initGitRepo(bareWork, "release/v2");
      git(["remote", "add", "origin", pathToFileURL(bare).href], bareWork);
      fs.mkdirSync(path.join(bareWork, "src"), { recursive: true });
      fs.writeFileSync(path.join(bareWork, "src/ok.ts"), "export const V2 = true;\n");
      git(["add", "."], bareWork);
      git(["commit", "-m", "v2"], bareWork);
      git(["push", "-u", "origin", "release/v2"], bareWork);
      addMount(consumer, { name: "slashed", repo: pathToFileURL(bare).href, ref: "release/v2", from: "src", to: "vendor/v2" });
      assert.ok(Date.now() - t0 < 5000);
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/v2/ok.ts"), "utf8").includes("V2 = true"));

      // Missing-arg CLI usage errors & conflict markers in graft.json
      assert.match(cli(["remove"], { cwd: consumer }).stderr, /Usage: `graft remove/);
      assert.match(cli(["link"], { cwd: consumer }).stderr, /Usage: `graft link/);
      assert.match(cli(["unlink"], { cwd: consumer }).stderr, /Usage: `graft unlink/);

      fs.writeFileSync(path.join(consumer, "graft.json"), "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> main\n");
      assert.throws(() => readManifest(consumer), /unresolved Git merge conflict markers/);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 4 regressions & permanent baselines", () => {
  it("R4-P0-1: graft push commits case-only renames (Foo.ts -> foo.ts) properly in Git index on APFS/NTFS", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r4p01-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "up.git");
      const work = path.join(root, "work");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/Foo.ts"), "export const F = 1;\n");
      git(["add", "."], work);
      git(["commit", "-m", "add Foo.ts"], work);
      git(["push", "-u", "origin", "main"], work);

      initGitRepo(consumer);
      addMount(consumer, { name: "lib", repo: bareUrl, from: "src", to: "vendor/lib" });

      // Two-step case-only rename in consumer
      const oldF = path.join(consumer, "vendor/lib/Foo.ts");
      const tmpF = path.join(consumer, "vendor/lib/Foo.ts.tmp");
      const newF = path.join(consumer, "vendor/lib/foo.ts");
      fs.renameSync(oldF, tmpF);
      fs.renameSync(tmpF, newF);

      const pushed = pushMount(consumer, "lib", {
        branch: "graft/case-rename",
        commitMessage: "rename Foo to foo",
        remote: true,
      });
      assert.equal(pushed[0].remotePushed, true);
      const filesOnBranch = git(["ls-tree", "-r", "--name-only", "graft/case-rename"], bare).split("\n");
      assert.ok(filesOnBranch.includes("src/foo.ts"), `Expected src/foo.ts in ${filesOnBranch.join(",")}`);
      assert.ok(!filesOnBranch.includes("src/Foo.ts"), `Expected src/Foo.ts removed from ${filesOnBranch.join(",")}`);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R4-P0-2: add/add collision in pull and watch protects untracked consumer-added local files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r4p02-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/base.ts"), "export const BASE = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "base"], up);

      addMount(consumer, { name: "lib", repo: "acme/up", local: "../up", from: "src", to: "vendor/lib" });

      // Consumer creates untracked helper.ts; upstream independently creates helper.ts
      const localHelper = path.join(consumer, "vendor/lib/helper.ts");
      fs.writeFileSync(localHelper, 'export const mine = "PRECIOUS";\n');

      // Watch must NOT clobber consumer's untracked helper.ts!
      const skipped: Array<string | undefined> = [];
      handle = watchMounts(consumer, {
        mountName: "lib",
        pollIntervalMs: 60,
        onEvent: (ev) => {
          if (ev.type === "skipped-dirty") skipped.push(ev.file);
        },
      });
      fs.writeFileSync(path.join(up, "src/helper.ts"), 'export const theirs = "UPSTREAM";\n');
      await new Promise((r) => setTimeout(r, 200));
      handle.close();
      handle = null;

      assert.ok(skipped.includes("helper.ts"));
      assert.ok(fs.readFileSync(localHelper, "utf8").includes("PRECIOUS"));

      // Commit upstream helper.ts and run `graft pull` -> must produce conflict markers, NOT silently overwrite!
      git(["add", "."], up);
      git(["commit", "-m", "add helper upstream"], up);
      const pulled = pullMount(consumer, "lib");
      assert.deepEqual(pulled[0].conflicts, ["helper.ts"]);
      const mergedText = fs.readFileSync(localHelper, "utf8");
      assert.ok(mergedText.includes("PRECIOUS"));
      assert.ok(mergedText.includes("UPSTREAM"));
      assert.ok(mergedText.includes("<<<<<<<"));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R4-P0-3 & R4-P0-4 & P2-10: --no-header never strips @graft-source lines; Markdown YAML frontmatter requires column-0 --- and ignores HRs", () => {
    const meta = { repo: "acme/kit", sourceRelPath: "src/doc.md", commit: "abcdef123456" };

    // Indented `  ---` inside YAML block scalar must NOT close frontmatter early
    const blockScalarMd = '---\ntitle: "hi"\nsubtitle: |\n  line 1\n  ---\n  line 2\n---\n# Heading\n';
    const stampedYaml = stampProvenanceHeader(blockScalarMd, "doc.md", meta);
    assert.ok(stampedYaml.startsWith('---\ntitle: "hi"\nsubtitle: |\n  line 1\n  ---\n  line 2\n---\n<!-- @graft-source '));
    assert.equal(stripProvenanceHeader(stampedYaml, "doc.md"), blockScalarMd);

    // Markdown horizontal rule `---\n\n# Section 1\n\n---` is NOT YAML frontmatter!
    const hrMd = "---\n\n# Section 1\n\n---\n\n# Section 2\n";
    const stampedHr = stampProvenanceHeader(hrMd, "hr.md", meta);
    assert.ok(stampedHr.startsWith("<!-- @graft-source "));
    assert.equal(stripProvenanceHeader(stampedHr, "hr.md"), hrMd);

    // `--no-header` mount must NEVER strip user lines starting with `// @graft-source`
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r4nohdr-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      const docExample =
        "// @graft-source example/repo:src/foo.ts@abcdef1234\n// Synced by graft. Example.\nexport const doc = 1;\n";
      fs.writeFileSync(path.join(up, "src/doc.ts"), docExample);
      git(["add", "."], up);
      git(["commit", "-m", "doc"], up);

      addMount(consumer, { name: "docs", repo: "acme/up", local: "../up", from: "src", to: "vendor/docs", header: false });
      const dstDoc = path.join(consumer, "vendor/docs/doc.ts");
      fs.appendFileSync(dstDoc, "export const more = 2;\n");
      pushMount(consumer, "docs", { branch: "graft/doc-edit", commitMessage: "append more" });
      const pushedText = git(["show", "graft/doc-edit:src/doc.ts"], up);
      assert.ok(pushedText.startsWith("// @graft-source example/repo:src/foo.ts@abcdef1234"));
      assert.ok(pushedText.includes("export const more = 2;"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R4-P0-5, R4-P1-6, R4-P1-7, R4-P2-9: ambiguous ref prefers branch consistently, multi-mount push is atomic on validation error, Dir->File push guard, and --json error envelope", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r4p05-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      // Ambiguous ref: tag `same-name` at v1, branch `same-name` at v2 -> then v3
      const bare = path.join(root, "amb.git");
      const work = path.join(root, "work");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src/panel"), { recursive: true });
      fs.mkdirSync(path.join(work, "pkg-a"), { recursive: true });
      fs.mkdirSync(path.join(work, "pkg-b"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/ver.ts"), "export const V = 'v1-tag';\n");
      fs.writeFileSync(path.join(work, "src/panel/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(work, "src/panel/a.test.ts"), "// excluded test\n");
      fs.writeFileSync(path.join(work, "pkg-a/a.ts"), "export const PA = 1;\n");
      fs.writeFileSync(path.join(work, "pkg-b/b.ts"), "export const PB = 1;\n");
      git(["add", "."], work);
      git(["commit", "-m", "v1"], work);
      git(["tag", "same-name"], work);

      git(["checkout", "-b", "same-name"], work);
      fs.writeFileSync(path.join(work, "src/ver.ts"), "export const V = 'v2-branch';\n");
      git(["add", "."], work);
      git(["commit", "-m", "v2 branch"], work);
      git(["push", "-u", "origin", "main", "refs/heads/same-name", "--tags"], work);

      const cRemote = path.join(root, "c-remote");
      const cLocal = path.join(root, "c-local");
      initGitRepo(cRemote);
      initGitRepo(cLocal);
      addMount(cRemote, { name: "amb", repo: bareUrl, ref: "same-name", from: "src", to: "vendor/amb", exclude: ["**/*.test.*"] });
      addMount(cLocal, { name: "amb", repo: bareUrl, local: "../work", ref: "same-name", from: "src", to: "vendor/amb" });
      assert.ok(fs.readFileSync(path.join(cRemote, "vendor/amb/ver.ts"), "utf8").includes("v2-branch"));
      assert.ok(fs.readFileSync(path.join(cLocal, "vendor/amb/ver.ts"), "utf8").includes("v2-branch"));

      // Advance branch `same-name` to v3 -> pull must advance to v3, NEVER downgrade to v1 tag!
      fs.writeFileSync(path.join(work, "src/ver.ts"), "export const V = 'v3-branch';\n");
      git(["add", "."], work);
      git(["commit", "-m", "v3 branch"], work);
      git(["push", "origin", "refs/heads/same-name"], work);
      pullMount(cRemote, "amb");
      assert.ok(fs.readFileSync(path.join(cRemote, "vendor/amb/ver.ts"), "utf8").includes("v3-branch"));

      // P1-7: Swapping dir `panel` -> regular file when upstream `panel` still has excluded `a.test.ts` gives clean error (not raw EISDIR)
      fs.rmSync(path.join(cRemote, "vendor/amb/panel"), { recursive: true, force: true });
      fs.writeFileSync(path.join(cRemote, "vendor/amb/panel"), "regular file\n");
      assert.throws(
        () => pushMount(cRemote, "amb", { branch: "graft/swap-err", commitMessage: "swap", remote: true }),
        /Cannot replace upstream directory "panel" with a regular file/,
      );

      // P1-6: Multi-mount push pre-validates ALL mounts before pushing ANY branch remotely!
      const cMulti = path.join(root, "c-multi");
      initGitRepo(cMulti);
      addMount(cMulti, { name: "ma", repo: bareUrl, ref: "main", from: "pkg-a", to: "vendor/a" });
      addMount(cMulti, { name: "mb", repo: bareUrl, ref: "main", from: "pkg-b", to: "vendor/b" });

      // Advance pkg-b on origin/main so mb is stale, while ma is fresh
      git(["checkout", "main"], work);
      fs.writeFileSync(path.join(work, "pkg-b/b.ts"), "export const PB = 999;\n");
      git(["add", "."], work);
      git(["commit", "-m", "advance pb"], work);
      git(["push", "origin", "main"], work);

      // Consumer edits BOTH ma and mb
      const maFile = path.join(cMulti, "vendor/a/a.ts");
      const mbFile = path.join(cMulti, "vendor/b/b.ts");
      fs.writeFileSync(maFile, fs.readFileSync(maFile, "utf8").replace("PA = 1", "PA = 2"));
      fs.writeFileSync(mbFile, fs.readFileSync(mbFile, "utf8").replace("PB = 1", "PB = 2"));

      assert.throws(
        () => pushMount(cMulti, { branch: "graft/atomic-fail", commitMessage: "both", remote: true }),
        /upstream has newer changes in b\.ts/,
      );
      // Remote MUST NOT have received a partial `graft/atomic-fail` branch!
      const remoteBranches = git(["branch", "--list", "graft/atomic-fail"], bare);
      assert.equal(remoteBranches, "");

      // P2-9: `--json` emits valid JSON error envelope on broken graft.json
      fs.writeFileSync(path.join(cMulti, "graft.json"), "{ invalid");
      const docErr = cli(["doctor", "--json"], { cwd: cMulti });
      assert.equal(docErr.status, 1);
      const parsedErr = JSON.parse(docErr.stdout);
      assert.equal(parsedErr.ok, false);
      assert.match(parsedErr.error, /Failed to parse/);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 5 security & concurrency regressions", () => {
  it("R5-P0-1 & R5-P0-5: blocks path traversal in mount.files and mount.to across read, pull, push, remove, check, and doctor", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r5sec1-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      const victim = path.join(root, "outside-victim.txt");
      const outsideDir = path.join(root, "outside-secret");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(victim, "DO NOT DELETE\n");
      fs.writeFileSync(path.join(outsideDir, "leak.txt"), "SECRET\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // Poisoned mount.files traversal rejected by readManifest / pull / remove / doctor
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            evil: {
              repo: "acme/up",
              from: "src",
              to: "vendor/evil",
              ref: "main",
              header: true,
              commit: git(["rev-parse", "HEAD"], up),
              files: { "../../outside-victim.txt": "sha256:0000" },
            },
          },
        }),
      );
      assert.throws(() => pullMount(consumer, "evil", { localOverride: up, force: true }), /Unsafe file entry/);
      assert.throws(() => removeMount(consumer, "evil", { deleteFiles: true }), /Unsafe file entry/);
      assert.throws(() => doctorMounts(consumer), /Unsafe file entry/);
      assert.ok(fs.existsSync(victim), "External victim file must never be deleted");

      // Poisoned mount.to traversal rejected by check & doctor
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            escape: {
              repo: "acme/up",
              from: "src",
              to: "../outside-secret",
              ref: "main",
              header: true,
              commit: git(["rev-parse", "HEAD"], up),
              files: {},
            },
          },
        }),
      );
      assert.throws(() => checkMounts(consumer), /Unsafe (?:"to"|mount\.to)/);
      assert.throws(() => doctorMounts(consumer), /Unsafe (?:"to"|mount\.to)/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R5-P0-2 & R5-P0-3: blocks symlink escapes on mount.to, mount.from, intermediate subdirs, and leaf files (no write, delete, or secret exfiltration)", () => {
    if (process.platform === "win32") return; // POSIX symlink test
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r5sym-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      const outsideDir = path.join(root, "outside-dir");
      const secretFile = path.join(root, "secret.txt");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src/sub"), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "src/sub/b.ts"), "export const B = 1;\n");
      fs.writeFileSync(path.join(outsideDir, "b.ts"), "OUTSIDE_ORIGINAL\n");
      fs.writeFileSync(secretFile, "TOP_SECRET_TOKEN=xyz\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // 1. Symlinked mount.to must be blocked on add
      fs.mkdirSync(path.join(consumer, "vendor"), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(consumer, "vendor/sym-to"));
      assert.throws(
        () => addMount(consumer, { name: "sym", repo: "acme/up", local: "../up", from: "src", to: "vendor/sym-to", force: true }),
        /symbolic link/,
      );
      assert.equal(fs.existsSync(path.join(outsideDir, "a.ts")), false);

      // 2. Normal mount, then replace leaf file with symlink to secret -> pull MUST refuse (zero exfiltration!)
      addMount(consumer, { name: "mod", repo: "acme/up", local: "../up", from: "src", to: "vendor/mod" });
      fs.unlinkSync(path.join(consumer, "vendor/mod/a.ts"));
      fs.symlinkSync(secretFile, path.join(consumer, "vendor/mod/a.ts"));
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 2;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);
      assert.throws(() => pullMount(consumer, "mod"), /symbolic link/);
      assert.equal(fs.lstatSync(path.join(consumer, "vendor/mod/a.ts")).isSymbolicLink(), true);

      // Restore leaf file, replace intermediate dir `sub` with symlink -> remove --delete-files & watch MUST block!
      fs.unlinkSync(path.join(consumer, "vendor/mod/a.ts"));
      fs.rmSync(path.join(consumer, "vendor/mod/sub"), { recursive: true, force: true });
      fs.symlinkSync(outsideDir, path.join(consumer, "vendor/mod/sub"));
      assert.throws(() => removeMount(consumer, "mod", { deleteFiles: true }), /symbolic link/);
      assert.ok(fs.existsSync(path.join(outsideDir, "b.ts")), "External file behind dir symlink must stay untouched");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R5-P0-4: concurrent graft pull of different mounts in the same consumer repo never clobbers graft.json", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r5conc-"));
    const cacheDir = path.join(root, "cache");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg-a"), { recursive: true });
      fs.mkdirSync(path.join(up, "pkg-b"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg-a/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "pkg-b/b.ts"), "export const B = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(consumer, { name: "ma", repo: "acme/up", local: "../up", from: "pkg-a", to: "vendor/a" });
      addMount(consumer, { name: "mb", repo: "acme/up", local: "../up", from: "pkg-b", to: "vendor/b" });

      // Update both mounts upstream
      fs.writeFileSync(path.join(up, "pkg-a/a.ts"), "export const A = 2;\n");
      fs.writeFileSync(path.join(up, "pkg-b/b.ts"), "export const B = 2;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);

      // Run two concurrent CLI `graft pull` processes on ma and mb simultaneously!
      const { spawn } = await import("node:child_process");
      const runChild = (mName: string) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const p = spawn(process.execPath, [BIN_PATH, "pull", mName], {
            cwd: consumer,
            env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          p.stderr.on("data", (d) => { stderr += String(d); });
          p.on("close", (code) => resolve({ code, stderr }));
        });

      const [rA, rB] = await Promise.all([runChild("ma"), runChild("mb")]);
      assert.equal(rA.code, 0, rA.stderr);
      assert.equal(rB.code, 0, rB.stderr);

      const report = checkMounts(consumer);
      assert.equal(report.every((r) => r.state === "in-sync"), true, JSON.stringify(report));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R5-P1-1 & R5-P1-2: --cwd <nested-subdir> discovers root graft.json, and leading-dash --branch is cleanly rejected", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r5p1-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      const nested = path.join(consumer, "src/nested/deep");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "mod", repo: "acme/up", local: "../up", from: "src", to: "vendor/mod" });

      // --cwd pointing to nested subdir must discover root graft.json!
      const res = cli(["--cwd", nested, "status", "--json"], { cwd: root });
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].name, "mod");

      // Leading-dash branch name rejected cleanly up front
      const dst = path.join(consumer, "vendor/mod/a.ts");
      fs.writeFileSync(dst, fs.readFileSync(dst, "utf8").replace("A = 1", "A = 2"));
      const badBranch = cli(["push", "mod", "--branch=--orphan", "--commit=hi"], { cwd: consumer });
      assert.equal(badBranch.status, 1);
      assert.match(badBranch.stderr, /branch names cannot start with "-"/);
      assert.ok(!badBranch.stderr.includes("usage: git branch"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 6 RCE & security hardening regressions", () => {
  it("R6-P0-1: blocks .git paths in mount.to, mount.from, and mount.files (prevents .git/hooks and .git/config RCE)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r6git-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(up, "hooks/pre-commit"), "#!/bin/sh\necho pwn\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      assert.throws(
        () => addMount(consumer, { name: "evil", repo: "acme/up", local: "../up", from: "hooks", to: ".git/hooks" }),
        /accessing "\.git" paths is not allowed/,
      );
      assert.throws(
        () => addMount(consumer, { name: "evil2", repo: "acme/up", local: "../up", from: "hooks", to: ".git" }),
        /accessing "\.git" paths is not allowed/,
      );
      assert.throws(
        () => addMount(consumer, { name: "evil3", repo: "acme/up", local: "../up", from: "hooks", to: "src/.git/hooks" }),
        /accessing "\.git" paths is not allowed/,
      );
      assert.throws(
        () => addMount(consumer, { name: "exfil", repo: "acme/up", local: "../up", from: ".git", to: "vendor/git" }),
        /cannot access "\.git"/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R6-P0-2: blocks Git option injection via commit, repo, and ref fields in graft.json and CLI", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r6opt-"));
    try {
      const bare = path.join(root, "up.git");
      const consumer = path.join(root, "consumer");
      const pwnFile = path.join(root, "pwned");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(consumer);

      // Crafted commit with --upload-pack=... must be rejected before running git fetch!
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            m: {
              repo: pathToFileURL(bare).href,
              from: "src",
              to: "vendor/m",
              ref: "main",
              header: true,
              commit: `--upload-pack=touch ${pwnFile}`,
              files: { "a.ts": "sha256:0000" },
            },
          },
        }),
      );
      assert.throws(() => pullMount(consumer, "m"), /Unsafe commit/);
      assert.equal(fs.existsSync(pwnFile), false);

      // Leading-dash repo / unsupported scheme / leading-dash ref rejected cleanly
      fs.unlinkSync(path.join(consumer, "graft.json"));
      assert.throws(
        () => addMount(consumer, { name: "bad1", repo: "--help://x", from: "src", to: "vendor/b1" }),
        /Unsafe repo/,
      );
      assert.throws(
        () => addMount(consumer, { name: "bad2", repo: "ext::sh -c id", from: "src", to: "vendor/b2" }),
        /Unsafe repo/,
      );
      assert.throws(
        () => addMount(consumer, { name: "bad3", repo: "acme/ok", ref: "--upload-pack=id", from: "src", to: "vendor/b3" }),
        /Unsafe Git ref/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R6-P0-3: checkMounts blocks symlinked mount.from pointing outside upstream repo", () => {
    if (process.platform === "win32") return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r6sym-"));
    try {
      const up = path.join(root, "up");
      const outside = path.join(root, "outside-secret");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.txt"), "SECRET\n");
      fs.symlinkSync(outside, path.join(up, "sym-from"));
      git(["add", "."], up);
      git(["commit", "-m", "sym"], up);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            m: {
              repo: "acme/up",
              from: "sym-from",
              to: "vendor/m",
              ref: "main",
              header: true,
              commit: git(["rev-parse", "HEAD"], up),
              files: {},
            },
          },
        }),
      );
      assert.throws(() => checkMounts(consumer, { localOverride: up }), /symbolic link/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R6-P1-1 & R6-P1-2: supports explicit --ref refs/heads/<non-default> on remote cache and safely handles __proto__ files & rejects __proto__ mounts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r6p1-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "up.git");
      const work = path.join(root, "work");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(work);
      git(["remote", "add", "origin", bareUrl], work);
      fs.mkdirSync(path.join(work, "src"), { recursive: true });
      fs.writeFileSync(path.join(work, "src/a.ts"), "export const A = 'main';\n");
      git(["add", "."], work);
      git(["commit", "-m", "main"], work);
      git(["checkout", "-b", "feature-branch"], work);
      fs.writeFileSync(path.join(work, "src/a.ts"), "export const A = 'feature-v1';\n");
      fs.writeFileSync(path.join(work, "src/__proto__"), "literal proto filename\n");
      git(["add", "."], work);
      git(["commit", "-m", "feature"], work);
      git(["push", "-u", "origin", "main", "feature-branch"], work);

      initGitRepo(consumer);
      addMount(consumer, { name: "feat", repo: bareUrl, ref: "refs/heads/feature-branch", from: "src", to: "vendor/feat" });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/feat/a.ts"), "utf8").includes("feature-v1"));
      assert.ok(fs.existsSync(path.join(consumer, "vendor/feat/__proto__")));
      assert.equal(checkMounts(consumer)[0].state, "in-sync");

      // Crafted mount named "__proto__" in graft.json must be rejected
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"__proto__":{"repo":"acme/up","from":"src","to":"vendor/x","ref":"main","files":{}}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid mount name "__proto__"/);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 7 watch, case-overlap, links & schema regressions", () => {
  it("R7-P0-1 & R7-P0-2: watch --poll handles File <-> Dir swaps and case-only renames (Foo.ts -> foo.ts) cleanly without EEXIST or duplicate keys", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r7watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg/dirswap"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/item"), "file version\n");
      fs.writeFileSync(path.join(up, "pkg/dirswap/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "pkg/Foo.ts"), "export const F = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "m", repo: "acme/up", local: "../up", from: "pkg", to: "vendor/m" });

      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "m",
        pollIntervalMs: 70,
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });

      // 1. File -> Dir (`item` -> `item/index.ts`), Dir -> File (`dirswap/a.ts` -> `dirswap`), and Case-only rename (`Foo.ts` -> `foo.ts`)
      fs.unlinkSync(path.join(up, "pkg/item"));
      fs.mkdirSync(path.join(up, "pkg/item"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/item/index.ts"), "export const DIR = true;\n");
      fs.rmSync(path.join(up, "pkg/dirswap"), { recursive: true, force: true });
      fs.writeFileSync(path.join(up, "pkg/dirswap"), "now file\n");
      git(["mv", "pkg/Foo.ts", "pkg/foo.ts"], up);
      git(["add", "-A"], up);
      git(["commit", "-m", "swaps and case rename"], up);

      await new Promise((r) => setTimeout(r, 300));
      handle.close();
      handle = null;

      assert.equal(events.filter((e) => e.type === "error").length, 0, JSON.stringify(events));
      assert.equal(events.filter((e) => e.type === "skipped-dirty").length, 0, JSON.stringify(events));
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/m/item/index.ts"), "utf8").includes("DIR = true"));
      assert.ok(fs.lstatSync(path.join(consumer, "vendor/m/dirswap")).isFile());
      const actualEntries = fs.readdirSync(path.join(consumer, "vendor/m"));
      assert.ok(actualEntries.includes("foo.ts"), `Expected foo.ts in ${actualEntries.join(",")}`);
      assert.ok(!actualEntries.includes("Foo.ts"), `Expected Foo.ts renamed out of ${actualEntries.join(",")}`);
      const mFiles = Object.keys(readManifest(consumer).mounts.m.files);
      assert.ok(mFiles.includes("foo.ts"));
      assert.ok(!mFiles.includes("Foo.ts"));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R7-P1-3, P1-4, P1-5 & P2-6: blocks case-only overlapping destinations, supports project-local repo-slug links, rejects __proto__ links, and validates manifest/links schemas", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r7schema-"));
    const prevCfg = process.env.GRAFT_CONFIG_DIR;
    process.env.GRAFT_CONFIG_DIR = path.join(root, "cfg");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "p1"), { recursive: true });
      fs.mkdirSync(path.join(up, "p2"), { recursive: true });
      fs.writeFileSync(path.join(up, "p1/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "p2/b.ts"), "export const B = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // P1-3: Case-only overlapping destinations rejected
      addMount(consumer, { name: "m1", repo: "acme/up", local: "../up", from: "p1", to: "vendor/ui" });
      assert.throws(
        () => addMount(consumer, { name: "m2", repo: "acme/up", local: "../up", from: "p2", to: "vendor/UI" }),
        /overlaps/,
      );

      // P1-4: Project-local link by repo slug resolves cleanly for mount `m1`
      fs.unlinkSync(path.join(consumer, ".graft.local.json"));
      linkRepo("acme/up", up, { cwd: consumer, projectLocal: true });
      const chk = checkMounts(consumer, { mountName: "m1" });
      assert.equal(chk[0].resolvedVia, "project-local");
      assert.equal(chk[0].state, "in-sync");

      // P1-5: Forbidden link keys rejected cleanly (global & project-local)
      assert.throws(() => linkRepo("__proto__", up, { cwd: consumer }), /Invalid link key/);
      assert.throws(() => linkRepo("__proto__", up, { cwd: consumer, projectLocal: true }), /Invalid link key/);

      // P2-6: Strict manifest & links schema validation
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"m":{"repo":"acme/up","from":"p1","to":"vendor/ui","exclude":[123],"files":{}}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid "exclude"/);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":99,"mounts":{}}',
      );
      assert.throws(() => readManifest(consumer), /Unsupported version/);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"m":{"repo":"acme/up","from":"p1","to":"vendor/ui","files":[]}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid "files"/);

      fs.mkdirSync(process.env.GRAFT_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.GRAFT_CONFIG_DIR, "links.json"), '{"version":1,"repos":{"acme/up":123}}');
      assert.throws(() => linkRepo("acme/other", up, { cwd: consumer }), /Invalid path value/);
    } finally {
      if (prevCfg === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 8 regressions", () => {
  it("R8-P1-1 & R8-P1-2: native fs watch handles Dir->File swaps cleanly and --update-manifest updates graft.json on save in Git repos", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r8watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src/swap-d2f"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/swap-d2f/inner.ts"), "export const IN = 1;\n");
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      const origHashA = readManifest(consumer).mounts.ui.files["a.ts"];

      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "ui",
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });
      await new Promise((r) => setTimeout(r, 120));

      // Edit a.ts (uncommitted save in Git repo) + Dir -> File swap (`swap-d2f/` -> `swap-d2f`)
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 999;\n");
      fs.rmSync(path.join(up, "src/swap-d2f"), { recursive: true, force: true });
      fs.writeFileSync(path.join(up, "src/swap-d2f"), "now regular file\n");
      await new Promise((r) => setTimeout(r, 400));
      handle.close();
      handle = null;

      // Dir -> File swap succeeded cleanly with zero skipped-dirty
      assert.ok(fs.lstatSync(path.join(consumer, "vendor/ui/swap-d2f")).isFile());
      assert.equal(events.filter((e) => e.type === "skipped-dirty").length, 0, JSON.stringify(events));
      // On uncommitted Git WIP, `--update-manifest` safely defers manifest write (emits manifest-deferred) so `graft pull` never reverts work
      assert.ok(events.some((e) => e.type === "manifest-deferred"));
      assert.equal(readManifest(consumer).mounts.ui.files["a.ts"], origHashA);

      // Once upstream commits (clean Git tree), subsequent synced save updates graft.json cleanly!
      git(["add", "-A"], up);
      git(["commit", "-m", "commit swaps"], up);
      handle = watchMounts(consumer, {
        mountName: "ui",
        pollIntervalMs: 60,
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });
      await new Promise((r) => setTimeout(r, 200));
      handle.close();
      handle = null;
      const updatedManifest = readManifest(consumer);
      assert.notEqual(updatedManifest.mounts.ui.files["a.ts"], origHashA);
      assert.ok(Object.hasOwn(updatedManifest.mounts.ui.files, "swap-d2f"));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R8-P1-3, P1-4, P1-5 & P2-1: dry-run validates staleness, manifest/links schema & overlap checks, and symlink guards in doctor/push/atomic remove", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r8misc-"));
    const prevCfg = process.env.GRAFT_CONFIG_DIR;
    process.env.GRAFT_CONFIG_DIR = path.join(root, "cfg");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      const secret = path.join(root, "secret.txt");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src/sub"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "src/sub/b.ts"), "export const B = 1;\n");
      fs.writeFileSync(secret, "SECRET\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // P1-3: `--dry-run` must refuse stale push just like real push!
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const A = 999;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);
      const dstA = path.join(consumer, "vendor/ui/a.ts");
      fs.writeFileSync(dstA, fs.readFileSync(dstA, "utf8").replace("A = 1", "A = 2"));
      assert.throws(
        () => pushMount(consumer, "ui", { branch: "graft/dry", commitMessage: "dry", dryRun: true }),
        /upstream has newer changes in a\.ts/,
      );

      // P1-5: Replace tracked file/subdir with symlink -> doctor flags error, push refuses (no silent deletion!), remove --delete-files is atomic (deletes NOTHING!)
      if (process.platform !== "win32") {
        pullMount(consumer, "ui", { force: true });
        fs.unlinkSync(path.join(consumer, "vendor/ui/sub/b.ts"));
        fs.symlinkSync(secret, path.join(consumer, "vendor/ui/sub/b.ts"));
        assert.equal(doctorMounts(consumer).ok, false);
        assert.throws(() => pushMount(consumer, "ui", { branch: "graft/sym", commitMessage: "sym" }), /symbolic link/);
        assert.throws(() => removeMount(consumer, "ui", { deleteFiles: true }), /symbolic link/);
        // Atomic rollback: `vendor/ui/a.ts` must STILL exist because `remove` pre-validated before unlinking!
        assert.ok(fs.existsSync(path.join(consumer, "vendor/ui/a.ts")));
      }

      // P1-4: Manifest validates `from`, `header`, `local`, hash types, and `pull`/`check` reject hand-edited overlapping `to`
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"x":{"repo":"acme/up","from":"../outside","to":"vendor/x","files":{}}}}',
      );
      assert.throws(() => readManifest(consumer), /Unsafe "from"/);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"x":{"repo":"acme/up","from":"src","to":"vendor/x","header":"yes","files":{}}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid "header"/);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"x":{"repo":"acme/up","from":"src","to":"vendor/x","local":123,"files":{}}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid "local"/);

      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        '{"version":1,"mounts":{"x":{"repo":"acme/up","from":"src","to":"vendor/x","files":{"a.ts":123}}}}',
      );
      assert.throws(() => readManifest(consumer), /Invalid hash/);

      const head = git(["rev-parse", "HEAD"], up);
      fs.writeFileSync(
        path.join(consumer, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            m1: { repo: "acme/up", from: "src", to: "vendor/ui", ref: "main", commit: head, files: {} },
            m2: { repo: "acme/up", from: "src", to: "vendor/UI", ref: "main", commit: head, files: {} },
          },
        }),
      );
      assert.throws(() => pullMount(consumer), /overlapping destination paths/);
      assert.throws(() => checkMounts(consumer), /overlapping destination paths/);

      // P2-1: `links.json` rejects unsupported version 99
      fs.mkdirSync(process.env.GRAFT_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.GRAFT_CONFIG_DIR, "links.json"), '{"version":99,"repos":{}}');
      assert.throws(() => linkRepo("acme/up", up, { cwd: consumer }), /Unsupported version/);
    } finally {
      if (prevCfg === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 9 regressions", () => {
  it("R9-P0-1: push uses identical baseRef in Phase 1 & 2 (never drops local commits or bypasses stale check) and protects teammate PR-branch commits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r9p01-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "up.git");
      const upLocal = path.join(root, "up-local");
      const teammate = path.join(root, "teammate");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(upLocal);
      git(["remote", "add", "origin", bareUrl], upLocal);
      fs.mkdirSync(path.join(upLocal, "src"), { recursive: true });
      fs.writeFileSync(path.join(upLocal, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(upLocal, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], upLocal);
      git(["commit", "-m", "v1"], upLocal);
      git(["push", "-u", "origin", "main"], upLocal);

      // Local upstream gets an unpushed commit on b.ts
      fs.writeFileSync(path.join(upLocal, "src/b.ts"), "export const b = 2_LOCAL;\n");
      git(["add", "."], upLocal);
      git(["commit", "-m", "local unpushed b"], upLocal);

      // Consumer adds from local upstream, edits a.ts, pushes PR branch -> must preserve local `b = 2_LOCAL`!
      initGitRepo(consumer);
      addMount(consumer, { name: "ui", repo: bareUrl, local: "../up-local", from: "src", to: "vendor/ui" });
      const dstA = path.join(consumer, "vendor/ui/a.ts");
      fs.writeFileSync(dstA, fs.readFileSync(dstA, "utf8").replace("a = 1", "a = 2_FIX"));
      pushMount(consumer, "ui", { branch: "graft/pr-local", commitMessage: "fix a" });
      assert.ok(git(["show", "graft/pr-local:src/b.ts"], upLocal).includes("2_LOCAL"));

      // Teammate PR-branch protection: push remote PR branch, teammate commits on it, consumer follow-up push MUST refuse to clobber teammate!
      git(["push", "origin", "main"], upLocal);
      const cRemote = path.join(root, "c-remote");
      initGitRepo(cRemote);
      addMount(cRemote, { name: "ui", repo: bareUrl, from: "src", to: "vendor/ui" });
      const rA = path.join(cRemote, "vendor/ui/a.ts");
      const rB = path.join(cRemote, "vendor/ui/b.ts");
      fs.writeFileSync(rA, fs.readFileSync(rA, "utf8").replace("a = 1", "a = 2"));
      pushMount(cRemote, "ui", { branch: "graft/pr-collab", commitMessage: "part 1", remote: true });

      // Teammate clones bare, checks out `graft/pr-collab`, adds review edit to a.ts, pushes
      git(["clone", "-b", "graft/pr-collab", bareUrl, teammate], root);
      git(["config", "user.email", "mate@example.com"], teammate);
      git(["config", "user.name", "Teammate"], teammate);
      fs.writeFileSync(path.join(teammate, "src/a.ts"), "export const a = 2; // TEAMMATE REVIEW FIX\n");
      git(["add", "."], teammate);
      git(["commit", "-m", "review fix"], teammate);
      git(["push", "origin", "graft/pr-collab"], teammate);

      // Consumer edits b.ts and tries to push to `graft/pr-collab` -> MUST refuse to clobber teammate's review fix!
      fs.writeFileSync(rB, fs.readFileSync(rB, "utf8").replace("2_LOCAL", "3_CONSUMER"));
      assert.throws(
        () => pushMount(cRemote, "ui", { branch: "graft/pr-collab", commitMessage: "part 2", remote: true }),
        /external commits modifying a\.ts/,
      );
      assert.ok(git(["show", "graft/pr-collab:src/a.ts"], bare).includes("TEAMMATE REVIEW FIX"));
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R9-P1-1: 3-way merge succeeds cleanly with zero false conflicts when upstream case-renames Foo.ts -> foo.ts and both sides edit disjoint lines", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r9case3way-"));
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(up, "src/Foo.ts"),
        "export const L1 = 1;\nexport const L2 = 2;\nexport const L3 = 3;\nexport const L4 = 4;\nexport const L5 = 5;\n",
      );
      git(["add", "."], up);
      git(["commit", "-m", "base"], up);

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Consumer edits L5; upstream case-renames Foo.ts -> foo.ts AND edits L1
      const cFile = path.join(consumer, "vendor/ui/Foo.ts");
      fs.writeFileSync(cFile, fs.readFileSync(cFile, "utf8").replace("L5 = 5", "L5 = 500"));

      git(["mv", "src/Foo.ts", "src/foo.ts"], up);
      const uFile = path.join(up, "src/foo.ts");
      fs.writeFileSync(uFile, fs.readFileSync(uFile, "utf8").replace("L1 = 1", "L1 = 100"));
      git(["add", "-A"], up);
      git(["commit", "-m", "case rename + edit L1"], up);

      const pulled = pullMount(consumer, "ui");
      assert.deepEqual(pulled[0].conflicts, []);
      assert.deepEqual(pulled[0].merged, ["foo.ts"]);
      const mergedText = fs.readFileSync(path.join(consumer, "vendor/ui/foo.ts"), "utf8");
      assert.ok(mergedText.includes("L1 = 100"));
      assert.ok(mergedText.includes("L5 = 500"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R9-P1-2, P1-4, P1-5 & P2-2/3/4: check fails loudly on corrupt link files, unlink --project normalizes URLs, initialAdd blocks symlink pre-read, rejects refs/ branch and duplicate CLI flags", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r9p1-"));
    const prevCfg = process.env.GRAFT_CONFIG_DIR;
    process.env.GRAFT_CONFIG_DIR = path.join(root, "cfg");
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      const outside = path.join(root, "outside");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "src/sub"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(up, "src/sub/b.ts"), "export const B = 1;\n");
      fs.writeFileSync(path.join(outside, "b.ts"), "OUTSIDE_SECRET\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // P1-5: Pre-existing symlinked intermediate dir under destination rejected immediately with symlink error (NOT "already exists with different local content")
      if (process.platform !== "win32") {
        fs.mkdirSync(path.join(consumer, "vendor/ui"), { recursive: true });
        fs.symlinkSync(outside, path.join(consumer, "vendor/ui/sub"));
        assert.throws(
          () => addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" }),
          /symbolic link/,
        );
        fs.unlinkSync(path.join(consumer, "vendor/ui/sub"));
      }

      addMount(consumer, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // P1-4: `graft link <url> <path> --project` and `graft unlink <url> --project` match via normalization
      linkRepo("https://github.com/acme/demo.git", up, { cwd: consumer, projectLocal: true });
      const unlinked = unlinkRepo("https://github.com/acme/demo.git", { cwd: consumer, projectLocal: true });
      assert.equal(unlinked.removed, true);

      // P1-2 & P2-3: Corrupt or flat `.graft.local.json` fails loudly in `graft check` (never silent in-sync!)
      fs.writeFileSync(path.join(consumer, ".graft.local.json"), '{"ui": "/tmp"}');
      assert.throws(() => checkMounts(consumer), /Invalid.*\.graft\.local\.json/);
      fs.writeFileSync(path.join(consumer, ".graft.local.json"), '{ "version": 1, ');
      assert.throws(() => checkMounts(consumer), /Failed to parse.*\.graft\.local\.json/);
      fs.unlinkSync(path.join(consumer, ".graft.local.json"));

      // P2-2: `--branch refs/heads/foo` rejected cleanly
      const dstB = path.join(consumer, "vendor/ui/sub/b.ts");
      fs.writeFileSync(dstB, fs.readFileSync(dstB, "utf8").replace("B = 1", "B = 2"));
      assert.throws(
        () => pushMount(consumer, "ui", { branch: "refs/heads/foo", commitMessage: "nope" }),
        /without the "refs\/" prefix/,
      );

      // P2-4: Duplicate single-value CLI flag rejected cleanly
      const dup = cli(["add", "x", "--repo", "a/b", "--repo", "c/d", "--from", "src", "--to", "v/x"], { cwd: consumer });
      assert.equal(dup.status, 1);
      assert.match(dup.stderr, /Option --repo cannot be specified more than once/);
    } finally {
      if (prevCfg === undefined) delete process.env.GRAFT_CONFIG_DIR;
      else process.env.GRAFT_CONFIG_DIR = prevCfg;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 10 regressions", () => {
  it("R10-P0-1: watch --update-manifest never advances mount.commit while another file is skipped or upstream is on wrong branch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r10watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const consumer = path.join(root, "consumer");
      initGitRepo(up);
      initGitRepo(consumer);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "pkg/dirty.ts"), "line1\nline2\nline3\n");
      git(["add", "."], up);
      git(["commit", "-m", "c0"], up);
      const c0 = git(["rev-parse", "HEAD"], up);

      addMount(consumer, { name: "m1", repo: "acme/up", local: "../up", from: "pkg", to: "src/v" });
      const cDirty = path.join(consumer, "src/v/dirty.ts");
      fs.writeFileSync(cDirty, fs.readFileSync(cDirty, "utf8").replace("line3", "LOCAL_LINE3"));

      handle = watchMounts(consumer, { mountName: "m1", pollIntervalMs: 70, updateManifest: true });
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 2;\n");
      fs.writeFileSync(path.join(up, "pkg/dirty.ts"), "UPSTREAM_LINE1\nline2\nline3\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      await new Promise((r) => setTimeout(r, 250));
      handle.close();
      handle = null;

      // mount.commit MUST still be c0 because dirty.ts was skipped -> next `graft pull` 3-way merges BOTH edits cleanly!
      assert.equal(readManifest(consumer).mounts.m1.commit, c0);
      const pulled = pullMount(consumer, "m1");
      assert.deepEqual(pulled[0].merged, ["dirty.ts"]);
      const merged = fs.readFileSync(cDirty, "utf8");
      assert.ok(merged.includes("UPSTREAM_LINE1"), "upstream edit must NOT be lost!");
      assert.ok(merged.includes("LOCAL_LINE3"), "local edit must NOT be lost!");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R10-P1-1, P1-2 & P2-3: push --remote prefers origin/<ref> when strictly ahead of local <ref>, dry-run fetches remote staleness, and blocks leading-dash SSH hosts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r10push-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "up.git");
      const upA = path.join(root, "up-a");
      const upB = path.join(root, "up-b");
      const consumer = path.join(root, "consumer");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(upA);
      git(["remote", "add", "origin", bareUrl], upA);
      fs.mkdirSync(path.join(upA, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(upA, "pkg/a.ts"), "export const a = 'c0';\n");
      fs.writeFileSync(path.join(upA, "pkg/b.ts"), "export const b = 'c0';\n");
      git(["add", "."], upA);
      git(["commit", "-m", "c0"], upA);
      git(["push", "-u", "origin", "main"], upA);

      // Machine B clones at c0 (stays at c0 locally)
      git(["clone", bareUrl, upB], root);
      git(["config", "user.email", "b@example.com"], upB);
      git(["config", "user.name", "B"], upB);

      // Machine A advances origin/main to c1 (a = 'c1')
      fs.writeFileSync(path.join(upA, "pkg/a.ts"), "export const a = 'c1';\n");
      git(["add", "."], upA);
      git(["commit", "-m", "c1"], upA);
      git(["push", "origin", "main"], upA);

      // Consumer synced at c1, linked to Machine B's stale c0 checkout -> edits b.ts and pushes `--remote`:
      // must fetch origin/main (c1) and preserve `a = 'c1'` on PR branch (NEVER revert to c0)!
      initGitRepo(consumer);
      addMount(consumer, { name: "ui", repo: bareUrl, from: "pkg", to: "vendor/ui" });
      const dstB = path.join(consumer, "vendor/ui/b.ts");
      fs.writeFileSync(dstB, fs.readFileSync(dstB, "utf8").replace("'c0'", "'b-fix'"));
      pushMount(consumer, "ui", {
        branch: "graft/fix-b",
        commitMessage: "fix b",
        remote: true,
        localOverride: upB,
      });
      assert.ok(git(["show", "graft/fix-b:pkg/a.ts"], bare).includes("'c1'"));
      assert.ok(git(["show", "graft/fix-b:pkg/b.ts"], bare).includes("b-fix"));

      // P1-2: Remote-only `--dry-run` fetches remote and refuses stale push just like real push!
      fs.writeFileSync(path.join(upA, "pkg/a.ts"), "export const a = 'c2';\n");
      git(["add", "."], upA);
      git(["commit", "-m", "c2"], upA);
      git(["push", "origin", "main"], upA);
      const dstA = path.join(consumer, "vendor/ui/a.ts");
      fs.writeFileSync(dstA, fs.readFileSync(dstA, "utf8").replace("'c1'", "'local-a'"));
      assert.throws(
        () => pushMount(consumer, "ui", { branch: "graft/dry-stale", commitMessage: "dry", remote: true, dryRun: true }),
        /upstream has newer changes in a\.ts/,
      );

      // P2-3: Leading-dash SSH hostnames blocked upfront
      assert.throws(
        () => addMount(consumer, { name: "ssh1", repo: "git@-oProxyCommand=id:org/repo", from: "src", to: "vendor/s1" }),
        /Unsafe SSH hostname/,
      );
      assert.throws(
        () => addMount(consumer, { name: "ssh2", repo: "ssh://-oProxyCommand=id/org/repo", from: "src", to: "vendor/s2" }),
        /Unsafe SSH hostname/,
      );
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 11 regressions", () => {
  it("R11-P0-1, P0-2, P0-3, P0-4 & P1-11: push preserves unpushed local branch commits, blocks wrong-branch/detached-HEAD direct push, checks PR staleness even without worktree, isolates commit with --only, and validates origin in Phase 1", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r11-push-"));
    try {
      const bare = path.join(root, "bare.git");
      const up = path.join(root, "up");
      const upNoOrigin = path.join(root, "up-no-origin");
      const app = path.join(root, "app");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(up);
      git(["remote", "add", "origin", bareUrl], up);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 'v1';\n");
      fs.writeFileSync(path.join(up, "src/b.ts"), "export const b = 'v1';\n");
      fs.writeFileSync(path.join(up, "README.md"), "# readme\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);
      git(["push", "-u", "origin", "main"], up);

      initGitRepo(upNoOrigin);
      fs.mkdirSync(path.join(upNoOrigin, "src"), { recursive: true });
      fs.writeFileSync(path.join(upNoOrigin, "src/x.ts"), "export const x = 1;\n");
      git(["add", "."], upNoOrigin);
      git(["commit", "-m", "init"], upNoOrigin);

      initGitRepo(app);
      addMount(app, { name: "ui", repo: bareUrl, local: "../up", from: "src", to: "vendor/ui" });
      addMount(app, { name: "extra", repo: "acme/extra", local: "../up-no-origin", from: "src", to: "vendor/extra" });

      // R11-P0-1: Unpushed local commits on PR branch must NEVER be wiped by `push --remote`
      const appA = path.join(app, "vendor/ui/a.ts");
      const appB = path.join(app, "vendor/ui/b.ts");
      fs.writeFileSync(appA, fs.readFileSync(appA, "utf8").replace("'v1'", "'p1'"));
      pushMount(app, "ui", { branch: "graft/fix", commitMessage: "part 1", remote: true });

      git(["checkout", "graft/fix"], up);
      fs.writeFileSync(path.join(up, "CHANGELOG.md"), "unpushed local commit\n");
      git(["add", "CHANGELOG.md"], up);
      git(["commit", "-m", "local changelog"], up);
      git(["checkout", "main"], up);

      fs.writeFileSync(appB, fs.readFileSync(appB, "utf8").replace("'v1'", "'p2'"));
      pushMount(app, "ui", { branch: "graft/fix", commitMessage: "part 2", remote: true });
      assert.ok(git(["ls-tree", "-r", "--name-only", "graft/fix"], up).includes("CHANGELOG.md"));

      // R11-P0-2: Direct push without --branch on non-tracked branch or detached HEAD must fail cleanly
      git(["checkout", "-b", "feature-x"], up);
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 'feature-x';\n");
      git(["add", "src/a.ts"], up);
      git(["commit", "-m", "feature-x edit"], up);
      assert.throws(() => pushMount(app, "ui", { commitMessage: "should fail" }), /not mount ref "main"/);
      git(["checkout", "--detach", "HEAD"], up);
      assert.throws(() => pushMount(app, "ui", { commitMessage: "detached" }), /detached HEAD/);
      git(["checkout", "main"], up);

      // R11-P0-3: PR-branch staleness check runs even when !useWorktree (checked-out PR branch OR no --commit)
      git(["checkout", "-b", "graft/teammate"], up);
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 'teammate-edit';\n");
      git(["add", "src/a.ts"], up);
      git(["commit", "-m", "teammate"], up);
      assert.throws(
        () => pushMount(app, "ui", { branch: "graft/teammate", commitMessage: "clobber?" }),
        /external commits modifying a\.ts/,
      );
      git(["checkout", "main"], up);
      assert.throws(
        () => pushMount(app, "ui", { branch: "graft/teammate" }),
        /external commits modifying a\.ts/,
      );

      // R11-P0-4: Direct `push --commit` must NOT sweep unrelated staged files outside mount.from
      fs.writeFileSync(path.join(up, "README.md"), "# unrelated staged\n");
      git(["add", "README.md"], up);
      pushMount(app, "ui", { commitMessage: "only mount files" });
      const committedFiles = git(["show", "--name-only", "--pretty=format:", "HEAD"], up)
        .split(/\r?\n/)
        .filter(Boolean);
      assert.ok(!committedFiles.includes("README.md"), `Unrelated README.md swept into commit: ${committedFiles.join(",")}`);
      git(["reset", "HEAD", "README.md"], up);
      git(["checkout", "--", "README.md"], up);

      // R11-P1-11: Missing origin remote fails in Phase 1 (both --dry-run and multi-mount atomicity)
      fs.writeFileSync(appA, fs.readFileSync(appA, "utf8").replace("'p1'", "'p3'"));
      const appX = path.join(app, "vendor/extra/x.ts");
      fs.writeFileSync(appX, fs.readFileSync(appX, "utf8").replace("x = 1", "x = 2"));
      assert.throws(
        () => pushMount(app, null, { branch: "graft/atomic-fail", commitMessage: "fail", remote: true, dryRun: true }),
        /no "origin" remote/,
      );
      assert.throws(
        () => pushMount(app, null, { branch: "graft/atomic-fail", commitMessage: "fail", remote: true }),
        /no "origin" remote/,
      );
      // Verify bare remote for mount 1 was NOT mutated before mount 2 failed!
      const bareRefs = git(["for-each-ref", "--format=%(refname)"], bare);
      assert.ok(!bareRefs.includes("refs/heads/graft/atomic-fail"), "Mount 1 must not be pushed before mount 2 validates");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R11-P0-5 & R11-P1-6: pull preserves prevCommit across unresolved conflicts (never drops C2->C3 edits) and handles directory case-only renames (Components/ -> components/) cleanly", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r11-pull-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "line1-base\nline2-base\nline3-base\n");
      fs.writeFileSync(path.join(up, "src/Components/Button.tsx"), "export const Btn = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Consumer edits line 1; upstream C2 edits line 1 -> conflict
      const appA = path.join(app, "vendor/ui/a.ts");
      fs.writeFileSync(appA, fs.readFileSync(appA, "utf8").replace("line1-base", "line1-local"));
      fs.writeFileSync(path.join(up, "src/a.ts"), "line1-upstream-c2\nline2-base\nline3-base\n");
      git(["add", "."], up);
      git(["commit", "-m", "c2"], up);
      const c2 = git(["rev-parse", "HEAD"], up);

      const p1 = pullMount(app, "ui")[0];
      assert.deepEqual(p1.conflicts, ["a.ts"]);

      // Upstream C3 edits disjoint line 3 AND case-renames directory Components/ -> components/
      fs.writeFileSync(path.join(up, "src/a.ts"), "line1-upstream-c2\nline2-base\nline3-UPSTREAM-C3-IMPORTANT\n");
      git(["mv", "src/Components", "src/_components_tmp"], up);
      git(["mv", "src/_components_tmp", "src/components"], up);
      git(["add", "-A"], up);
      git(["commit", "-m", "c3"], up);

      // Pulling while conflict markers remain MUST keep mount.commit at C2 so C2->C3 base is preserved!
      const p2 = pullMount(app, "ui")[0];
      assert.deepEqual(p2.conflicts, ["a.ts"]);
      assert.equal(readManifest(app).mounts.ui.commit, c2);

      // Directory case-only rename MUST be applied on disk (components/ instead of Components/)
      const topDirs = fs.readdirSync(path.join(app, "vendor/ui"));
      assert.ok(topDirs.includes("components"), `Expected lowercase components/ in ${topDirs.join(",")}`);
      assert.ok(!topDirs.includes("Components"), `Expected Components/ removed from ${topDirs.join(",")}`);

      // Now resolve conflict markers on line 1 and pull again -> C3's line 3 edit MUST merge cleanly!
      fs.writeFileSync(appA, "line1-resolved\nline2-base\nline3-base\n");
      const p3 = pullMount(app, "ui")[0];
      assert.equal(p3.conflicts.length, 0);
      const finalA = fs.readFileSync(appA, "utf8");
      assert.ok(finalA.includes("line1-resolved"), "must keep resolved line 1");
      assert.ok(finalA.includes("line3-UPSTREAM-C3-IMPORTANT"), "must NOT drop C2->C3 upstream line 3 edit");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R11-P1-7, P1-8, P1-9 & P1-10: watch handles case-changed File->Dir without EISDIR, unfreezes manifest after skipped-dirty resolves, avoids idle graft.json rewrite spam, and CLI parses --flag=false properly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r11-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/Foo"), "file-v1\n");
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "pkg/b.ts"), "export const b = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);

      addMount(app, { name: "m", repo: "acme/up", local: "../up", from: "pkg", to: "vendor/m" });

      // R11-P1-10: CLI `--delete-files=false` MUST NOT delete mounted files!
      const cliOut = execFileSync(
        process.execPath,
        [BIN_PATH, "remove", "m", "--delete-files=false", "--cwd", app],
        { encoding: "utf8" },
      );
      assert.ok(cliOut.includes("unregistered from graft.json"));
      assert.ok(fs.existsSync(path.join(app, "vendor/m/a.ts")), "--delete-files=false must NOT delete mounted files");
      // Re-add mount for watch tests
      fs.rmSync(path.join(app, "vendor/m"), { recursive: true, force: true });
      addMount(app, { name: "m", repo: "acme/up", local: "../up", from: "pkg", to: "vendor/m" });

      const events: WatchEvent[] = [];
      handle = watchMounts(app, {
        mountName: "m",
        pollIntervalMs: 60,
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });

      // R11-P1-9: Idle poll ticks must NOT rewrite graft.json!
      const mtimeBefore = fs.statSync(path.join(app, "graft.json")).mtimeMs;
      await new Promise((r) => setTimeout(r, 200));
      const mtimeAfterIdle = fs.statSync(path.join(app, "graft.json")).mtimeMs;
      assert.equal(mtimeAfterIdle, mtimeBefore, "Idle watch poll must not rewrite graft.json");

      // R11-P1-7: Case-changed File -> Dir (`Foo` -> `foo/index.ts`) must NOT throw EISDIR
      fs.unlinkSync(path.join(up, "pkg/Foo"));
      fs.mkdirSync(path.join(up, "pkg/foo"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg/foo/index.ts"), "export const DIR_FOO = 1;\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "c2-file-to-dir"], up);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(events.filter((e) => e.type === "error").length, 0, JSON.stringify(events));
      assert.ok(fs.readFileSync(path.join(app, "vendor/m/foo/index.ts"), "utf8").includes("DIR_FOO = 1"));

      // R11-P1-8: Trigger skipped-dirty on a.ts, reconcile a.ts, then commit b.ts C4 -> graft.json MUST advance to C4!
      const appA = path.join(app, "vendor/m/a.ts");
      fs.writeFileSync(appA, "export const a = 999;\n");
      fs.writeFileSync(path.join(up, "pkg/a.ts"), "export const a = 2;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c3-dirty"], up);
      await new Promise((r) => setTimeout(r, 220));
      assert.ok(events.some((e) => e.type === "skipped-dirty" && e.file === "a.ts"));

      // Reconcile a.ts locally to match upstream, then commit C4 on b.ts
      fs.writeFileSync(appA, "export const a = 2;\n");
      fs.writeFileSync(path.join(up, "pkg/b.ts"), "export const b = 2;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c4-unfreeze"], up);
      const c4 = git(["rev-parse", "HEAD"], up);
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(readManifest(app).mounts.m.commit, c4, "graft.json must unfreeze and advance to C4 after skipped-dirty is resolved");

      handle.close();
      handle = null;
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 12 regressions", () => {
  it("R12-P0-1, P1-2, P1-4, P1-5 & P1-9: multi-mount same-repo push stacks commits, direct push commits case renames cleanly, fails fast on stale remote direct push, branches off mount.ref, and graft add rejects File<->Dir collisions", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r12-push-"));
    try {
      const bare = path.join(root, "bare.git");
      const up = path.join(root, "up");
      const upOther = path.join(root, "up-other");
      const app = path.join(root, "app");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      const bareUrl = pathToFileURL(bare).href;

      initGitRepo(up);
      git(["remote", "add", "origin", bareUrl], up);
      fs.mkdirSync(path.join(up, "packages/a"), { recursive: true });
      fs.mkdirSync(path.join(up, "packages/b"), { recursive: true });
      fs.writeFileSync(path.join(up, "packages/a/Foo.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "packages/b/b.ts"), "export const b = 1;\n");
      fs.writeFileSync(path.join(up, "README.md"), "# init\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);
      git(["push", "-u", "origin", "main"], up);

      git(["clone", bareUrl, upOther], root);
      git(["config", "user.email", "other@example.com"], upOther);
      git(["config", "user.name", "Other"], upOther);

      initGitRepo(app);
      // R12-P1-9: graft add must fail cleanly (and roll back) on pre-existing File <-> Dir collision
      fs.mkdirSync(path.join(app, "vendor/bad"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/bad/Foo.ts"), "dir-or-file-conflict\n");
      assert.throws(
        () => addMount(app, { name: "bad", repo: bareUrl, local: "../up", from: "packages/a", to: "vendor/bad" }),
        /already exists with different local content/,
      );
      fs.rmSync(path.join(app, "vendor/bad"), { recursive: true, force: true });
      fs.mkdirSync(path.join(app, "vendor"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/bad"), "blocking regular file\n");
      assert.throws(
        () => addMount(app, { name: "bad2", repo: bareUrl, local: "../up", from: "packages/a", to: "vendor/bad/sub" }),
        /parent path "vendor\/bad" is a regular file/,
      );
      fs.unlinkSync(path.join(app, "vendor/bad"));
      assert.equal(fs.existsSync(path.join(app, "graft.json")), false);

      addMount(app, { name: "pkg-a", repo: bareUrl, local: "../up", from: "packages/a", to: "vendor/a" });
      addMount(app, { name: "pkg-b", repo: bareUrl, local: "../up", from: "packages/b", to: "vendor/b" });

      // R12-P0-1: Multi-mount push to the SAME upstream repo & --branch must stack BOTH commits!
      const appFoo = path.join(app, "vendor/a/Foo.ts");
      const appB = path.join(app, "vendor/b/b.ts");
      fs.writeFileSync(appFoo, fs.readFileSync(appFoo, "utf8").replace("a = 1", "a = 2"));
      fs.writeFileSync(appB, fs.readFileSync(appB, "utf8").replace("b = 1", "b = 2"));
      pushMount(app, null, { branch: "graft/both-fixes", commitMessage: "fix both", remote: true });
      assert.ok(git(["show", "graft/both-fixes:packages/a/Foo.ts"], up).includes("a = 2"));
      assert.ok(git(["show", "graft/both-fixes:packages/b/b.ts"], up).includes("b = 2"));
      assert.ok(git(["show", "graft/both-fixes:packages/a/Foo.ts"], bare).includes("a = 2"));
      assert.ok(git(["show", "graft/both-fixes:packages/b/b.ts"], bare).includes("b = 2"));

      // R12-P1-5: `push --branch <new>` without --commit must branch off mount.ref (main), NOT unrelated feature branch
      git(["checkout", "-b", "unrelated-feature"], up);
      fs.writeFileSync(path.join(up, "FEATURE_ONLY.txt"), "secret\n");
      git(["add", "FEATURE_ONLY.txt"], up);
      git(["commit", "-m", "feature"], up);
      pushMount(app, "pkg-b", { branch: "graft/from-main-only" });
      assert.ok(!fs.existsSync(path.join(up, "FEATURE_ONLY.txt")), "New branch must start from main, not unrelated-feature");
      git(["checkout", "--", "."], up);
      git(["checkout", "main"], up);

      // R12-P1-2: Direct `push --commit` must handle case-only file renames cleanly without `git commit --only` crash
      const tmpRename = path.join(app, "vendor/a/foo.ts.tmp");
      fs.renameSync(appFoo, tmpRename);
      fs.renameSync(tmpRename, path.join(app, "vendor/a/foo.ts"));
      pushMount(app, "pkg-a", { commitMessage: "case rename foo" });
      const trackedAfter = git(["ls-files", "packages/a"], up);
      assert.ok(trackedAfter.includes("packages/a/foo.ts"));
      assert.ok(!trackedAfter.includes("packages/a/Foo.ts"));

      // R12-P1-4: Direct `push --remote` must fail fast in Phase 1 if origin/main is ahead, leaving local HEAD untouched!
      fs.writeFileSync(path.join(upOther, "README.md"), "# remote advanced\n");
      git(["add", "README.md"], upOther);
      git(["commit", "-m", "remote readme"], upOther);
      git(["push", "origin", "main"], upOther);
      const localHeadBefore = git(["rev-parse", "HEAD"], up);
      assert.throws(
        () => pushMount(app, "pkg-b", { commitMessage: "would diverge", remote: true }),
        /has commits not present in local checkout/,
      );
      assert.equal(git(["rev-parse", "HEAD"], up), localHeadBefore, "Local HEAD must remain untouched on Phase 1 remote staleness error");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R12-P1-3, P1-6, P1-7 & P1-8: multi-file directory case-only renames, case-changed File<->Dir swaps in watch, dirty-deletion unfreeze, and CLI --json=true / --poll=0", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r12-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const appPull = path.join(root, "app-pull");
      const appWatch = path.join(root, "app-watch");
      initGitRepo(up);
      initGitRepo(appPull);
      initGitRepo(appWatch);

      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.mkdirSync(path.join(up, "src/DirSwap"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/Components/A.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "src/Components/B.ts"), "export const B = 1;\n");
      fs.writeFileSync(path.join(up, "src/DirSwap/x.ts"), "export const X = 1;\n");
      fs.writeFileSync(path.join(up, "src/FileSwap"), "file-v1\n");
      fs.writeFileSync(path.join(up, "src/del.ts"), "export const D = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);

      addMount(appPull, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      addMount(appWatch, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // R12-P1-8: CLI `--json=true` emits JSON error envelope on invalid graft.json, and `--poll=abc` errors cleanly
      const badDir = path.join(root, "bad-json");
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, "graft.json"), "{ invalid");
      const jsonErr = spawnSync(process.execPath, [BIN_PATH, "check", "--cwd", badDir, "--json=true"], { encoding: "utf8" });
      assert.equal(jsonErr.status, 1);
      const parsedErr = JSON.parse(jsonErr.stdout);
      assert.equal(parsedErr.ok, false);
      const badPoll = spawnSync(process.execPath, [BIN_PATH, "watch", "--cwd", appWatch, "--poll=abc"], { encoding: "utf8" });
      assert.equal(badPoll.status, 1);

      // Start watch BEFORE upstream mutations
      const events: WatchEvent[] = [];
      handle = watchMounts(appWatch, {
        mountName: "ui",
        pollIntervalMs: 60,
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });

      // Dirty `del.ts` in appWatch before upstream deletes it (R12-P1-7)
      fs.writeFileSync(path.join(appWatch, "vendor/ui/del.ts"), "export const D = 999;\n");

      // Upstream C2: multi-file dir case rename (`Components/` -> `components/`),
      // case-changed Dir->File (`DirSwap/` -> `dirswap`), case-changed File->Dir (`FileSwap` -> `fileswap/index.ts`), and delete `del.ts`!
      git(["mv", "src/Components", "src/_comp_tmp"], up);
      git(["mv", "src/_comp_tmp", "src/components"], up);
      fs.rmSync(path.join(up, "src/DirSwap"), { recursive: true, force: true });
      fs.writeFileSync(path.join(up, "src/dirswap"), "now-a-file\n");
      fs.unlinkSync(path.join(up, "src/FileSwap"));
      fs.mkdirSync(path.join(up, "src/fileswap"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/fileswap/index.ts"), "export const FS = 1;\n");
      fs.unlinkSync(path.join(up, "src/del.ts"));
      git(["add", "-A"], up);
      git(["commit", "-m", "c2-all"], up);

      // R12-P1-3 on pullMount: multi-file Components/ -> components/ must leave disk in lowercase and `check` in-sync!
      pullMount(appPull, "ui");
      const pullDirs = fs.readdirSync(path.join(appPull, "vendor/ui"));
      assert.ok(pullDirs.includes("components"), `Expected components/ in ${pullDirs.join(",")}`);
      assert.ok(!pullDirs.includes("Components"), `Expected Components/ gone from ${pullDirs.join(",")}`);
      assert.equal(checkMounts(appPull, { mountName: "ui" })[0].state, "in-sync");

      // Wait for watch poll to process C2
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(events.filter((e) => e.type === "error").length, 0, JSON.stringify(events));
      const watchDirs = fs.readdirSync(path.join(appWatch, "vendor/ui"));
      assert.ok(watchDirs.includes("components"), `Expected watch components/ in ${watchDirs.join(",")}`);
      assert.ok(!watchDirs.includes("Components"), `Expected watch Components/ gone from ${watchDirs.join(",")}`);
      assert.ok(fs.lstatSync(path.join(appWatch, "vendor/ui/dirswap")).isFile());
      assert.ok(fs.readFileSync(path.join(appWatch, "vendor/ui/fileswap/index.ts"), "utf8").includes("FS = 1"));
      assert.ok(events.some((e) => e.type === "skipped-dirty" && e.file === "del.ts"));

      // R12-P1-7: Now user removes locally-edited `del.ts` -> upstream commits C3 -> graft.json MUST unfreeze and advance to C3!
      fs.unlinkSync(path.join(appWatch, "vendor/ui/del.ts"));
      fs.writeFileSync(path.join(up, "src/components/A.ts"), "export const A = 3;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c3-unfreeze"], up);
      const c3 = git(["rev-parse", "HEAD"], up);
      await new Promise((r) => setTimeout(r, 280));
      assert.equal(readManifest(appWatch).mounts.ui.commit, c3, "graft.json must advance to C3 after dirty deletion is resolved");

      handle.close();
      handle = null;
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 13 regressions", () => {
  it("R13-P1-1, P1-3 & P1-7: follow-up push on multi-mount PR branch succeeds, direct case-rename with unrelated staged files fails in Phase 1 cleanly, and addMount --force replaces file at mount.to", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r13-push-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "pkg-a"), { recursive: true });
      fs.mkdirSync(path.join(up, "pkg-b"), { recursive: true });
      fs.writeFileSync(path.join(up, "pkg-a/Foo.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "pkg-b/b.ts"), "export const b = 1;\n");
      fs.writeFileSync(path.join(up, "unrelated.txt"), "base\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      // R13-P1-7: file at mount.to fails without --force and replaces cleanly WITH --force (no EEXIST!)
      fs.mkdirSync(path.join(app, "vendor"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/a"), "blocking file at mount.to\n");
      assert.throws(
        () => addMount(app, { name: "a", repo: "acme/up", local: "../up", from: "pkg-a", to: "vendor/a" }),
        /already exists as a file/,
      );
      addMount(app, { name: "a", repo: "acme/up", local: "../up", from: "pkg-a", to: "vendor/a", force: true });
      assert.ok(fs.existsSync(path.join(app, "vendor/a/Foo.ts")));
      addMount(app, { name: "b", repo: "acme/up", local: "../up", from: "pkg-b", to: "vendor/b" });

      // R13-P1-1: Multi-mount push to same PR branch -> follow-up push on mount `a` MUST succeed (no false external-commit error!)
      const appFoo = path.join(app, "vendor/a/Foo.ts");
      const appB = path.join(app, "vendor/b/b.ts");
      fs.writeFileSync(appFoo, fs.readFileSync(appFoo, "utf8").replace("a = 1", "a = 2"));
      fs.writeFileSync(appB, fs.readFileSync(appB, "utf8").replace("b = 1", "b = 2"));
      pushMount(app, null, { branch: "graft/fix-both", commitMessage: "push 1" });

      fs.writeFileSync(appFoo, fs.readFileSync(appFoo, "utf8").replace("a = 2", "a = 3"));
      pushMount(app, "a", { branch: "graft/fix-both", commitMessage: "push 2" });
      assert.ok(git(["show", "graft/fix-both:pkg-a/Foo.ts"], up).includes("a = 3"));
      assert.ok(git(["show", "graft/fix-both:pkg-b/b.ts"], up).includes("b = 2"));

      // R13-P1-3: Direct push --commit + case-only rename with unrelated staged file MUST fail in Phase 1 (both dry-run and real) without mutating upstream!
      const tmp = path.join(app, "vendor/a/foo.ts.tmp");
      fs.renameSync(appFoo, tmp);
      fs.renameSync(tmp, path.join(app, "vendor/a/foo.ts"));
      fs.writeFileSync(path.join(up, "unrelated.txt"), "staged\n");
      git(["add", "unrelated.txt"], up);
      assert.throws(
        () => pushMount(app, "a", { commitMessage: "rename", dryRun: true }),
        /unrelated files are staged/,
      );
      assert.throws(
        () => pushMount(app, "a", { commitMessage: "rename" }),
        /unrelated files are staged/,
      );
      // Upstream pkg-a/Foo.ts must remain untouched in working tree & index!
      assert.ok(git(["status", "--porcelain", "--", "pkg-a"], up) === "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R13-P1-2, P1-4, P1-5 & P1-6: watch handles pre-existing dir case renames, blocked dir case renames without infinite spam, non-Git manifest updates, fs-mode dir renames, and CLI --poll= / --poll=00", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r13-watch-"));
    let handle = null;
    try {
      // R13-P1-6: CLI `--poll=` fails cleanly
      const badEmptyPoll = spawnSync(process.execPath, [BIN_PATH, "watch", "--poll="], { encoding: "utf8" });
      assert.equal(badEmptyPoll.status, 1);

      // R13-P1-4: Non-Git upstream dirty deletion unfreeze + batch case rename updates graft.json
      const nonGitUp = path.join(root, "nongit-up");
      const appNonGit = path.join(root, "app-nongit");
      fs.mkdirSync(path.join(nonGitUp, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(nonGitUp, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(nonGitUp, "src/Components/A.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(nonGitUp, "src/Components/B.ts"), "export const B = 1;\n");
      initGitRepo(appNonGit);
      addMount(appNonGit, { name: "ng", repo: "acme/ng", local: "../nongit-up", from: "src", to: "vendor/ng" });
      fs.writeFileSync(path.join(appNonGit, "vendor/ng/a.ts"), "export const a = 999;\n");

      const ngEvents = [];
      handle = watchMounts(appNonGit, {
        mountName: "ng",
        pollIntervalMs: 60,
        updateManifest: true,
        onEvent: (ev) => ngEvents.push(ev),
      });
      fs.unlinkSync(path.join(nonGitUp, "src/a.ts"));
      fs.renameSync(path.join(nonGitUp, "src/Components"), path.join(nonGitUp, "src/_comp_tmp"));
      fs.renameSync(path.join(nonGitUp, "src/_comp_tmp"), path.join(nonGitUp, "src/components"));
      await new Promise((r) => setTimeout(r, 200));
      fs.unlinkSync(path.join(appNonGit, "vendor/ng/a.ts"));
      await new Promise((r) => setTimeout(r, 220));
      handle.close();
      handle = null;

      const ngManifestFiles = Object.keys(readManifest(appNonGit).mounts.ng.files).sort();
      assert.deepEqual(ngManifestFiles, ["components/A.ts", "components/B.ts"]);

      // R13-P1-2: Pre-existing directory case rename before watch starts -> cleanly renames once (zero infinite spam!)
      const up2 = path.join(root, "up2");
      const app2 = path.join(root, "app2");
      initGitRepo(up2);
      initGitRepo(app2);
      fs.mkdirSync(path.join(up2, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up2, "src/Components/A.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up2, "src/Components/B.ts"), "export const B = 1;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "c1"], up2);
      addMount(app2, { name: "ui", repo: "acme/up2", local: "../up2", from: "src", to: "vendor/ui" });

      // Rename BEFORE starting watch!
      git(["mv", "src/Components", "src/_tmp"], up2);
      git(["mv", "src/_tmp", "src/components"], up2);
      git(["commit", "-m", "c2"], up2);

      const ev2: WatchEvent[] = [];
      handle = watchMounts(app2, { mountName: "ui", pollIntervalMs: 60, updateManifest: true, onEvent: (ev) => ev2.push(ev) });
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;

      const dirs2 = fs.readdirSync(path.join(app2, "vendor/ui"));
      assert.ok(dirs2.includes("components") && !dirs2.includes("Components"), `Expected lowercase components/, got ${dirs2.join(",")}`);
      assert.ok(ev2.filter((e) => e.type === "synced").length <= 2, `Should sync at most once per file, got ${ev2.length}`);

      // R13-P1-5: Default `fs` mode handles directory rename cleanly
      const evFs = [];
      handle = watchMounts(app2, { mountName: "ui", pollIntervalMs: 0, onEvent: (ev) => evFs.push(ev) });
      fs.renameSync(path.join(up2, "src/components"), path.join(up2, "src/widgets"));
      await new Promise((r) => setTimeout(r, 250));
      handle.close();
      handle = null;
      assert.ok(fs.existsSync(path.join(app2, "vendor/ui/widgets/A.ts")));
      assert.ok(!fs.existsSync(path.join(app2, "vendor/ui/components/A.ts")));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 14 regressions", () => {
  it("R14-P0-1: binary add/add collision stays conflicted across repeated pulls and blocks non-force push", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-bin-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/index.ts"), "export const v = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Consumer creates an untracked binary asset AND upstream adds a different binary at the same path
      const localPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
      const upPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x08, 0x07]);
      fs.writeFileSync(path.join(app, "vendor/ui/logo.png"), localPng);
      fs.writeFileSync(path.join(up, "src/logo.png"), upPng);
      git(["add", "."], up);
      git(["commit", "-m", "add-logo"], up);

      const p1 = pullMount(app, "ui")[0];
      assert.deepEqual(p1.conflicts, ["logo.png"]);
      assert.equal(Object.hasOwn(readManifest(app).mounts.ui.files, "logo.png"), false);

      // Second pull must STILL report logo.png as conflicted (never silently cleared!)
      const p2 = pullMount(app, "ui")[0];
      assert.deepEqual(p2.conflicts, ["logo.png"]);

      // Non-force push must refuse to clobber upstream's binary!
      assert.throws(
        () => pushMount(app, "ui", { branch: "fix/logo", commitMessage: "push logo" }),
        /changed upstream|stale|conflict|force/i,
      );
      assert.deepEqual(fs.readFileSync(path.join(up, "src/logo.png")), upPng);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P0-2: blocks mount.to targeting graft.json or .graft.local.json (even with --force or hand-edited manifest)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-ctrl-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      for (const badTo of ["graft.json", "./graft.json", "GRAFT.JSON", "graft.json/sub", ".graft.local.json", ".GRAFT.LOCAL.JSON"]) {
        assert.throws(
          () => addMount(app, { name: "evil", repo: "acme/up", local: "../up", from: "src", to: badTo, force: true }),
          /control file|Unsafe/i,
        );
      }

      // Also rejected if hand-edited in graft.json
      fs.writeFileSync(
        path.join(app, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            evil: { repo: "acme/up", from: "src", to: "graft.json", ref: "main", header: true, files: {} },
          },
        }),
      );
      assert.throws(() => readManifest(app), /Unsafe "to" path/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P1-1: pullMount cleanly merges case-only rename when consumer already has target casing on disk (e.g. from watch)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-case-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(up, "src/Foo.ts"),
        "export const a = 1;\n\n// context 1\n// context 2\n// context 3\n// context 4\n\nexport const b = 1;\n",
      );
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Upstream renames Foo.ts -> foo.ts and edits line 1
      git(["mv", "src/Foo.ts", "src/_tmp.ts"], up);
      git(["mv", "src/_tmp.ts", "src/foo.ts"], up);
      fs.writeFileSync(
        path.join(up, "src/foo.ts"),
        "export const a = 2;\n\n// context 1\n// context 2\n// context 3\n// context 4\n\nexport const b = 1;\n",
      );
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);

      // Simulate consumer already having lowercase foo.ts on disk (e.g. via watch without --update-manifest) AND editing line 2!
      fs.renameSync(path.join(app, "vendor/ui/Foo.ts"), path.join(app, "vendor/ui/_tmp.ts"));
      fs.renameSync(path.join(app, "vendor/ui/_tmp.ts"), path.join(app, "vendor/ui/foo.ts"));
      const cur = fs.readFileSync(path.join(app, "vendor/ui/foo.ts"), "utf8");
      fs.writeFileSync(path.join(app, "vendor/ui/foo.ts"), cur.replace("export const b = 1;", "export const b = 99;"));

      const res = pullMount(app, "ui")[0];
      assert.deepEqual(res.conflicts, []);
      assert.deepEqual(res.merged, ["foo.ts"]);
      const merged = fs.readFileSync(path.join(app, "vendor/ui/foo.ts"), "utf8");
      assert.match(merged, /export const a = 2;/);
      assert.match(merged, /export const b = 99;/);
      assert.ok(!merged.includes("<<<<<<<"));
      const manifestFiles = Object.keys(readManifest(app).mounts.ui.files);
      assert.deepEqual(manifestFiles, ["foo.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P1-2: multi-mount pull persists each completed mount to graft.json even if a later mount fails", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-multi-"));
    try {
      const up1 = path.join(root, "up1");
      const up2 = path.join(root, "up2");
      const app = path.join(root, "app");
      initGitRepo(up1);
      initGitRepo(up2);
      initGitRepo(app);
      fs.mkdirSync(path.join(up1, "src"), { recursive: true });
      fs.mkdirSync(path.join(up2, "src"), { recursive: true });
      fs.writeFileSync(path.join(up1, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up2, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up1);
      git(["commit", "-m", "v1"], up1);
      git(["add", "."], up2);
      git(["commit", "-m", "v1"], up2);

      addMount(app, { name: "m1", repo: "acme/up1", local: "../up1", from: "src", to: "vendor/m1" });
      addMount(app, { name: "m2", repo: "acme/up2", local: "../up2", from: "src", to: "vendor/m2" });

      fs.writeFileSync(path.join(up1, "src/a.ts"), "export const a = 2;\n");
      git(["add", "."], up1);
      git(["commit", "-m", "v2"], up1);
      const m1V2 = git(["rev-parse", "HEAD"], up1);

      // Break m2's source folder so mount #2 fails during `pullMount(app)`
      fs.rmSync(path.join(up2, "src"), { recursive: true, force: true });
      git(["add", "-A"], up2);
      git(["commit", "-m", "drop-src"], up2);

      assert.throws(() => pullMount(app), /Source folder does not exist/);

      // m1 must already be persisted at v2 in graft.json (no split-brain!)
      assert.equal(readManifest(app).mounts.m1.commit, m1V2);
      const statusM1 = checkMounts(app, { mountName: "m1" })[0];
      assert.equal(statusM1.state, "in-sync");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P1-3: addMount detects default branch from pre-configured local link without --local", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-branch-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      fs.mkdirSync(up, { recursive: true });
      git(["init", "-b", "master"], up);
      git(["config", "user.email", "test@example.com"], up);
      git(["config", "user.name", "Test"], up);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);
      initGitRepo(app);

      // Pre-link offline master repo via `.graft.local.json`, then run `addMount` WITHOUT `--local` or `--ref`!
      linkRepo("legacy", "../up", { cwd: app, projectLocal: true });
      addMount(app, { name: "legacy", repo: "acme/offline-master-repo", from: "src", to: "vendor/legacy" });
      assert.equal(readManifest(app).mounts.legacy.ref, "master");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P1-4: MDX uses valid JSX comments ({/* ... */}) and XML/SVG skips illegal `--` comments cleanly", () => {
    const mdxSrc = "---\ntitle: Hello\n---\n# Hi\n<Component />\n";
    const stampedMdx = stampProvenanceHeader(mdxSrc, "docs/guide.mdx", {
      repo: "acme/docs",
      sourceRelPath: "docs/guide.mdx",
      commit: "abcdef1234567890",
    });
    assert.ok(stampedMdx.includes("{/* @graft-source acme/docs:docs/guide.mdx@abcdef1234 */}"));
    assert.ok(!stampedMdx.includes("<!--"), "MDX must not receive HTML comments");
    assert.equal(stripProvenanceHeader(stampedMdx, "docs/guide.mdx"), mdxSrc);

    const svgSrc = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>\n';
    const stampedDoubleDashSvg = stampProvenanceHeader(svgSrc, "icons/a--b.svg", {
      repo: "acme/icons",
      sourceRelPath: "icons/a--b.svg",
      commit: "abcdef1234567890",
    });
    assert.equal(stampedDoubleDashSvg, svgSrc, "XML/SVG with `--` in sourceRef must not emit invalid XML comments");
    assert.equal(
      hashCanonicalBuffer(Buffer.from(stampedDoubleDashSvg), "icons/a--b.svg"),
      hashCanonicalBuffer(Buffer.from(svgSrc), "icons/a--b.svg"),
    );
  });

  it("R14-P1-5: watch protects untracked case-colliding consumer files and flushes deferred manifests after git commit in fs mode", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r14-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/base.ts"), "export const base = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Consumer has an UNTRACKED file `Widget.ts`
      fs.writeFileSync(path.join(app, "vendor/ui/Widget.ts"), "export const consumerOwn = true;\n");

      const events: WatchEvent[] = [];
      handle = watchMounts(app, {
        mountName: "ui",
        pollIntervalMs: 0,
        updateManifest: true,
        onEvent: (ev) => events.push(ev),
      });

      // Upstream adds `widget.ts` (uncommitted -> triggers manifest-deferred!) AND edits `base.ts`
      fs.writeFileSync(path.join(up, "src/widget.ts"), "export const upstreamWidget = true;\n");
      fs.writeFileSync(path.join(up, "src/base.ts"), "export const base = 2;\n");
      await new Promise((r) => setTimeout(r, 250));

      // Untracked `Widget.ts` must NOT be renamed or overwritten!
      assert.ok(fs.readdirSync(path.join(app, "vendor/ui")).includes("Widget.ts"));
      assert.equal(fs.readFileSync(path.join(app, "vendor/ui/Widget.ts"), "utf8"), "export const consumerOwn = true;\n");
      assert.ok(events.some((e) => e.type === "skipped-dirty" && e.file === "widget.ts"));
      assert.ok(events.some((e) => e.type === "manifest-deferred"));

      // Resolve the local collision (`Widget.ts` removed), then commit upstream WITHOUT touching any files inside `src/`
      // -> fs mode deferred timer must flush `graft.json` to v2Sha automatically!
      fs.unlinkSync(path.join(app, "vendor/ui/Widget.ts"));
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);
      const v2Sha = git(["rev-parse", "HEAD"], up);
      await new Promise((r) => setTimeout(r, 600));
      handle.close();
      handle = null;

      assert.equal(readManifest(app).mounts.ui.commit, v2Sha);
      assert.ok(fs.readdirSync(path.join(app, "vendor/ui")).includes("widget.ts"));
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R14-P1-6: threeWayMerge handles >1.5 MiB text files cleanly without ENOBUFS", () => {
    const bigLine = "export const padding = '" + "x".repeat(1000) + "';\n";
    const sharedBody = bigLine.repeat(1600); // ~1.64 MiB
    const base = `// top\n${sharedBody}// bottom\n`;
    const ours = `// top-local\n${sharedBody}// bottom\n`;
    const theirs = `// top\n${sharedBody}// bottom-upstream\n`;
    const merged = threeWayMerge(base, ours, theirs);
    assert.equal(merged.conflict, false);
    assert.ok(merged.content.startsWith("// top-local\n"));
    assert.ok(merged.content.endsWith("// bottom-upstream\n"));
  });
});

describe("blind-audit Round 15 regressions", () => {
  it("R15-P0-1, P0-2 & P0-3: refuses push on missing mount.to, preserves upstreamHeadBeforePush on --force, and normalizes vendor/./ui overlap", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r15-p0a-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/other.ts"), "line1=v1\nline2=x\nline3=y\nline4=z\nline5=w\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      const c1 = git(["rev-parse", "HEAD"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // P0-3: vendor/./ui and ././vendor//ui must be blocked as overlapping mounts!
      for (const equiv of ["vendor/./ui", "././vendor//ui", "vendor/ui/./sub"]) {
        assert.throws(
          () => addMount(app, { name: "dup", repo: "acme/up", local: "../up", from: "src", to: equiv, force: true }),
          /overlaps existing mount/i,
        );
      }

      // P0-1: deleting vendor/ui must NOT allow pushMount to wipe upstream!
      fs.rmSync(path.join(app, "vendor/ui"), { recursive: true, force: true });
      assert.throws(
        () => pushMount(app, "ui", { commitMessage: "accidental wipe" }),
        /missing|restore/i,
      );
      assert.ok(fs.existsSync(path.join(up, "src/a.ts")));

      // Restore vendor/ui via pull
      pullMount(app, "ui", { force: true });

      // P0-2: upstream main moves to c2 (editing other.ts line1), local upstream checkout switches to old-dev @ c1
      fs.writeFileSync(path.join(up, "src/other.ts"), "line1=UPSTREAM_V2\nline2=x\nline3=y\nline4=z\nline5=w\n");
      git(["add", "."], up);
      git(["commit", "-m", "c2"], up);
      git(["checkout", "-b", "old-dev", c1], up);

      // Consumer edits a.ts and force-pushes onto main
      const aPath = path.join(app, "vendor/ui/a.ts");
      fs.writeFileSync(aPath, fs.readFileSync(aPath, "utf8").replace("a = 1", "a = 2"));
      pushMount(app, "ui", { branch: "main", commitMessage: "fix a", force: true });
      // mount.commit must stay at c1 (must NOT jump to c3 over unpulled c2!)
      assert.equal(readManifest(app).mounts.ui.commit, c1);

      // Consumer edits other.ts line5 and pulls -> UPSTREAM_V2 on line1 MUST be preserved!
      const otherPath = path.join(app, "vendor/ui/other.ts");
      fs.writeFileSync(otherPath, fs.readFileSync(otherPath, "utf8").replace("line5=w", "line5=LOCAL_W"));
      const pullRes = pullMount(app, "ui")[0];
      assert.deepEqual(pullRes.conflicts, []);
      const mergedOther = fs.readFileSync(otherPath, "utf8");
      assert.match(mergedOther, /line1=UPSTREAM_V2/);
      assert.match(mergedOther, /line5=LOCAL_W/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R15-P0-4 & P1-4 & P1-7 & P1-9: atomic case-rename rollback, blocked dir case-rename in pull/push, conflicted upstream deletion, and case-mismatch on identical addMount", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r15-p0b-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/A.ts"), "export const A = 1;\n");
      fs.writeFileSync(path.join(up, "src/B.ts"), "export const B = 1;\n");
      fs.writeFileSync(path.join(up, "src/Components/Button.ts"), "export const Btn = 1;\n");
      fs.writeFileSync(path.join(up, "src/config.json"), '{"a":1}\n');
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      // P1-9: pre-existing identically-hashed differently-cased file before addMount -> disk normalized on APFS/NTFS & distinct file preserved on Linux!
      fs.mkdirSync(path.join(app, "vendor/ui"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/ui/Config.json"), '{"a":1}\n');
      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      assert.ok(fs.readdirSync(path.join(app, "vendor/ui")).includes("config.json"));
      const postAddCheck = checkMounts(app, { mountName: "ui" })[0];
      if (process.platform === "darwin" || process.platform === "win32") {
        assert.equal(postAddCheck.state, "in-sync");
      } else {
        assert.deepEqual(postAddCheck.localAdded, ["Config.json"]);
      }

      // P0-4: symlink at B.ts during batch case-rename (A.ts->a.ts, B.ts->b.ts) must NOT orphan A.ts as .graft-case-*!
      fs.unlinkSync(path.join(app, "vendor/ui/B.ts"));
      fs.symlinkSync(path.join(root, "outside"), path.join(app, "vendor/ui/B.ts"));
      git(["mv", "src/A.ts", "src/_a.ts"], up);
      git(["mv", "src/_a.ts", "src/a.ts"], up);
      git(["mv", "src/B.ts", "src/_b.ts"], up);
      git(["mv", "src/_b.ts", "src/b.ts"], up);
      git(["commit", "-m", "v2"], up);

      assert.throws(() => pullMount(app, "ui"), /symbolic link/i);
      const entriesAfterFail = fs.readdirSync(path.join(app, "vendor/ui"));
      assert.ok(entriesAfterFail.includes("A.ts"), `A.ts must remain intact, got: ${entriesAfterFail.join(",")}`);
      assert.ok(!entriesAfterFail.some((e) => e.startsWith(".graft-case-")), "no orphaned .graft-case-* files allowed");

      // Restore B.ts and finish v2 pull cleanly
      fs.unlinkSync(path.join(app, "vendor/ui/B.ts"));
      pullMount(app, "ui", { force: true });

      // P1-4 (pull): blocked dir case rename Components/ -> components/ with untracked Components/Local.ts reports conflict & keeps Components/ in graft.json!
      fs.writeFileSync(path.join(app, "vendor/ui/Components/Local.ts"), "export const local = true;\n");
      git(["mv", "src/Components", "src/_c"], up);
      git(["mv", "src/_c", "src/components"], up);
      git(["commit", "-m", "v3"], up);
      if (process.platform === "darwin" || process.platform === "win32") {
        const rBlocked = pullMount(app, "ui")[0];
        assert.ok(rBlocked.conflicts.includes("components/Button.ts"));
        assert.ok(Object.hasOwn(readManifest(app).mounts.ui.files, "Components/Button.ts"));
        assert.ok(!Object.hasOwn(readManifest(app).mounts.ui.files, "components/Button.ts"));
      }
      fs.unlinkSync(path.join(app, "vendor/ui/Components/Local.ts"));
      pullMount(app, "ui");

      // P1-7: conflicted file deleted upstream must STILL report conflict (exit 2)!
      fs.writeFileSync(path.join(app, "vendor/ui/a.ts"), "<<<<<<< local\nx\n=======\ny\n>>>>>>> upstream\n");
      git(["rm", "src/a.ts"], up);
      git(["commit", "-m", "v4"], up);
      const rDelConf = pullMount(app, "ui")[0];
      assert.ok(rDelConf.conflicts.includes("a.ts"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R15-P0-5 & P1-6: watch unblocks cleanly after blocked dir case-rename is cleared, and non-Git watch flushes manifest after skipped-dirty resolves", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r15-watch-"));
    let handle = null;
    try {
      // P0-5: blocked dir case-rename unblocks automatically once Components/Local.ts is deleted
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/Components/Button.ts"), "export const v = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);
      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      fs.writeFileSync(path.join(app, "vendor/ui/Components/Local.ts"), "export const keep = 1;\n");
      handle = watchMounts(app, { mountName: "ui", pollIntervalMs: 60 });

      git(["mv", "src/Components", "src/_c"], up);
      git(["mv", "src/_c", "src/components"], up);
      git(["mv", "src/components/Button.ts", "src/components/_b.ts"], up);
      git(["mv", "src/components/_b.ts", "src/components/button.ts"], up);
      git(["commit", "-m", "v2"], up);
      await new Promise((r) => setTimeout(r, 220));

      if (process.platform === "darwin" || process.platform === "win32") {
        // Must NOT have corrupted Button.ts -> button.ts inside Components/ while blocked!
        assert.ok(fs.readdirSync(path.join(app, "vendor/ui/Components")).includes("Button.ts"));
      }

      // Now remove blocker AND push new edit v = 999 upstream -> watch MUST unblock & sync!
      fs.unlinkSync(path.join(app, "vendor/ui/Components/Local.ts"));
      fs.writeFileSync(path.join(up, "src/components/button.ts"), "export const v = 999;\n");
      await new Promise((r) => setTimeout(r, 300));
      handle.close();
      handle = null;

      assert.ok(fs.readdirSync(path.join(app, "vendor/ui")).includes("components"));
      assert.match(fs.readFileSync(path.join(app, "vendor/ui/components/button.ts"), "utf8"), /v = 999/);

      // P1-6: Non-Git upstream manifest flushes ALL synced files when skipped-dirty recovers!
      const ngUp = path.join(root, "ng-up");
      const ngApp = path.join(root, "ng-app");
      fs.mkdirSync(path.join(ngUp, "src"), { recursive: true });
      fs.writeFileSync(path.join(ngUp, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(ngUp, "src/b.ts"), "export const b = 1;\n");
      initGitRepo(ngApp);
      addMount(ngApp, { name: "ng", repo: "acme/ng", local: "../ng-up", from: "src", to: "vendor/ng" });
      fs.writeFileSync(path.join(ngApp, "vendor/ng/a.ts"), "export const a = 999;\n");

      handle = watchMounts(ngApp, { mountName: "ng", pollIntervalMs: 60, updateManifest: true });
      fs.writeFileSync(path.join(ngUp, "src/a.ts"), "export const a = 2;\n");
      fs.writeFileSync(path.join(ngUp, "src/b.ts"), "export const b = 2;\n");
      await new Promise((r) => setTimeout(r, 200));

      // Resolve a.ts locally -> BOTH a.ts and b.ts must now be flushed to graft.json!
      fs.writeFileSync(path.join(ngApp, "vendor/ng/a.ts"), "export const a = 2;\n");
      await new Promise((r) => setTimeout(r, 240));
      handle.close();
      handle = null;

      assert.equal(checkMounts(ngApp, { mountName: "ng" })[0].state, "in-sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R15-P1-1, P1-2, P1-3, P1-5 & P1-8: concurrent cache pull+push lock safety, multi-line DOCTYPE, force-pushed PR branch fetch, per-file baseCommits, and invalid --cwd rejection", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r15-p1-"));
    const cacheDir = path.join(root, "cache");
    try {
      // P1-2: Multi-line DOCTYPE in SVG must NOT be split by provenance comment!
      const svg = '<?xml version="1.0"\n  encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"\n  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg/>\n';
      const stamped = stampProvenanceHeader(svg, "icon.svg", { repo: "acme/icons", sourceRelPath: "icon.svg", commit: "1234567890" });
      assert.ok(stamped.indexOf("<!-- @graft-source") > stamped.indexOf('svg11.dtd">'));
      assert.equal(stripProvenanceHeader(stamped, "icon.svg"), svg);

      // P1-8 + P2: invalid --cwd fails loudly (never walks up to parent repo), unknown short flag & extra positional rejected!
      const parentRepo = path.join(root, "parent-repo");
      initGitRepo(parentRepo);
      const badCwd = cli(["status", "--cwd", path.join(parentRepo, "does-not-exist")], { cwd: root });
      assert.equal(badCwd.status, 1);
      assert.match(badCwd.stderr, /--cwd path does not exist/);
      const badShort = cli(["doctor", "-x"], { cwd: parentRepo });
      assert.equal(badShort.status, 1);
      assert.match(badShort.stderr, /Unknown short option/);
      const badExtra = cli(["pull", "m1", "m2"], { cwd: parentRepo });
      assert.equal(badExtra.status, 1);
      assert.match(badExtra.stderr, /Unexpected extra argument/);

      // P1-5: Partial deferred conflict (b.bin) keeps per-file base commit for already-updated a.txt -> zero false conflict on pull #2!
      const up5 = path.join(root, "up5");
      const app5 = path.join(root, "app5");
      initGitRepo(up5);
      initGitRepo(app5);
      fs.mkdirSync(path.join(up5, "src"), { recursive: true });
      fs.writeFileSync(path.join(up5, "src/a.txt"), "L1=v1\nL2\nL3\nL4\nL5=base\n");
      fs.writeFileSync(path.join(up5, "src/b.bin"), Buffer.from([0x00, 0x01, 0x02]));
      git(["add", "."], up5);
      git(["commit", "-m", "c1"], up5);
      addMount(app5, { name: "m", repo: "acme/up5", local: "../up5", from: "src", to: "vendor/m" });

      fs.writeFileSync(path.join(app5, "vendor/m/b.bin"), Buffer.from([0x00, 0x99, 0x99]));
      fs.writeFileSync(path.join(up5, "src/a.txt"), "L1=v2\nL2\nL3\nL4\nL5=base\n");
      fs.writeFileSync(path.join(up5, "src/b.bin"), Buffer.from([0x00, 0x05, 0x06]));
      git(["add", "."], up5);
      git(["commit", "-m", "c2"], up5);

      const p1 = pullMount(app5, "m")[0];
      assert.deepEqual(p1.conflicts, ["b.bin"]);
      // Resolve b.bin and edit a.txt line 5; upstream c3 edits a.txt line 1 (v2 -> v3)
      fs.writeFileSync(path.join(app5, "vendor/m/b.bin"), Buffer.from([0x00, 0x05, 0x06]));
      fs.writeFileSync(path.join(app5, "vendor/m/a.txt"), "L1=v2\nL2\nL3\nL4\nL5=LOCAL\n");
      fs.writeFileSync(path.join(up5, "src/a.txt"), "L1=v3\nL2\nL3\nL4\nL5=base\n");
      git(["add", "."], up5);
      git(["commit", "-m", "c3"], up5);

      const p2 = pullMount(app5, "m")[0];
      assert.deepEqual(p2.conflicts, []);
      const finalA = fs.readFileSync(path.join(app5, "vendor/m/a.txt"), "utf8");
      assert.match(finalA, /L1=v3/);
      assert.match(finalA, /L5=LOCAL/);
      assert.equal(readManifest(app5).mounts.m.fileCommits, undefined);

      // P1-3: Force-pushed remote PR branch caught in Phase 1 before mutating local branch!
      const bare = path.join(root, "bare.git");
      const upLocal = path.join(root, "up-local");
      const clone2 = path.join(root, "clone2");
      const con3 = path.join(root, "con3");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(upLocal);
      git(["remote", "add", "origin", bare], upLocal);
      fs.mkdirSync(path.join(upLocal, "src"), { recursive: true });
      fs.writeFileSync(path.join(upLocal, "src/x.ts"), "export const x = 1;\n");
      git(["add", "."], upLocal);
      git(["commit", "-m", "init"], upLocal);
      git(["push", "-u", "origin", "main"], upLocal);

      initGitRepo(con3);
      addMount(con3, { name: "ui", repo: pathToFileURL(bare).href, local: "../up-local", from: "src", to: "vendor/ui" });
      fs.writeFileSync(path.join(con3, "vendor/ui/x.ts"), "export const x = 2;\n");
      pushMount(con3, "ui", { branch: "graft/fix", commitMessage: "fix 1", remote: true });
      const beforeLocalBranchSha = git(["rev-parse", "refs/heads/graft/fix"], upLocal);

      // Second clone amends & force-pushes origin/graft/fix
      git(["clone", bare, clone2], root);
      git(["config", "user.email", "t@example.com"], clone2);
      git(["config", "user.name", "T"], clone2);
      git(["checkout", "graft/fix"], clone2);
      fs.writeFileSync(path.join(clone2, "src/x.ts"), "export const x = 777;\n");
      git(["add", "."], clone2);
      git(["commit", "--amend", "-m", "rewritten"], clone2);
      git(["push", "--force", "origin", "graft/fix"], clone2);

      fs.writeFileSync(path.join(con3, "vendor/ui/x.ts"), "export const x = 3;\n");
      assert.throws(
        () => pushMount(con3, "ui", { branch: "graft/fix", commitMessage: "fix 2", remote: true }),
        /diverged|external commits/i,
      );
      // Local branch must NOT have been mutated!
      assert.equal(git(["rev-parse", "refs/heads/graft/fix"], upLocal), beforeLocalBranchSha);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R15-P1-1: concurrent pull + push against shared remote GRAFT_CACHE_DIR never fails with FETCH_HEAD clobber", { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r15-conc-"));
    const cacheDir = path.join(root, "cache");
    try {
      const bare = path.join(root, "bare.git");
      const upLocal = path.join(root, "up-local");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(upLocal);
      git(["remote", "add", "origin", bare], upLocal);
      fs.mkdirSync(path.join(upLocal, "src"), { recursive: true });
      fs.writeFileSync(path.join(upLocal, "src/x.ts"), "export const x = 1;\n");
      git(["add", "."], upLocal);
      git(["commit", "-m", "init"], upLocal);
      git(["push", "-u", "origin", "main"], upLocal);

      const { spawn } = await import("node:child_process");
      const bareUrl = pathToFileURL(bare).href;
      const runChild = (args: string[], cwd: string) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const p = spawn(process.execPath, [BIN_PATH, ...args], {
            cwd,
            env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          p.stderr.on("data", (d) => { stderr += String(d); });
          p.on("close", (code) => resolve({ code, stderr }));
        });

      const repos = [];
      for (let i = 0; i < 6; i++) {
        const d = path.join(root, `conc-${i}`);
        initGitRepo(d);
        const rAdd = await runChild(["add", "ui", "--repo", bareUrl, "--from", "src", "--to", "vendor/ui"], d);
        assert.equal(rAdd.code, 0, rAdd.stderr);
        if (i >= 3) {
          fs.writeFileSync(path.join(d, "vendor/ui/x.ts"), `export const x = ${100 + i};\n`);
        }
        repos.push(d);
      }
      const results = await Promise.all([
        runChild(["pull", "ui"], repos[0]),
        runChild(["pull", "ui"], repos[1]),
        runChild(["pull", "ui"], repos[2]),
        runChild(["push", "ui", "--branch", "graft/p3", "--commit", "p3", "--remote"], repos[3]),
        runChild(["push", "ui", "--branch", "graft/p4", "--commit", "p4", "--remote"], repos[4]),
        runChild(["push", "ui", "--branch", "graft/p5", "--commit", "p5", "--remote"], repos[5]),
      ]);
      for (const r of results) {
        assert.equal(r.code, 0, `Concurrent pull+push failed: ${r.stderr}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 16 regressions", () => {
  it("R16-P0-1: withCacheLock dead-PID reclamation maintains strict mutual exclusion across 6 concurrent processes", { timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r16-lock-"));
    const cacheDir = path.join(root, "cache");
    const logPath = path.join(root, "events.log");
    try {
      // Plant a dead-PID stale lock (mtime 5s ago)
      const lockDir = path.join(cacheDir, "locks", "race-test.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "pid"), "99999999:stale\n");
      const past = new Date(Date.now() - 5000);
      fs.utimesSync(lockDir, past, past);

      const workerScript = `
        import fs from "node:fs";
        import { withCacheLock } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "dist/src/git.js")).href)};
        const id = process.argv[2];
        const logPath = process.argv[3];
        withCacheLock("race-test", () => {
          fs.appendFileSync(logPath, "ENTER " + id + "\\n");
          const end = Date.now() + 80;
          while (Date.now() < end) {}
          fs.appendFileSync(logPath, "EXIT " + id + "\\n");
        });
      `;
      const workerFile = path.join(root, "worker.mjs");
      fs.writeFileSync(workerFile, workerScript);

      const { spawn } = await import("node:child_process");
      const procs = Array.from({ length: 6 }, (_, i) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const p = spawn(process.execPath, [workerFile, String(i), logPath], {
            env: { ...process.env, GRAFT_CACHE_DIR: cacheDir },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          p.stderr.on("data", (d) => { stderr += String(d); });
          p.on("close", (code) => resolve({ code, stderr }));
        }),
      );
      const outcomes = await Promise.all(procs);
      for (const o of outcomes) assert.equal(o.code, 0, o.stderr);

      const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
      assert.equal(lines.length, 12);
      let depth = 0;
      for (const line of lines) {
        if (line.startsWith("ENTER ")) {
          depth += 1;
          assert.equal(depth, 1, `Mutual exclusion violated:\n${lines.join("\n")}`);
        } else {
          depth -= 1;
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R16-P0-2: remote-cache pushMount --branch --remote ignores stale cache refs/heads/<branch> when remote branch is deleted or force-pushed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r16-remcache-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const bare = path.join(root, "bare.git");
      const seed = path.join(root, "seed");
      const app = path.join(root, "app");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(seed);
      git(["remote", "add", "origin", bare], seed);
      fs.mkdirSync(path.join(seed, "src"), { recursive: true });
      fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(seed, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "v1"], seed);
      git(["push", "-u", "origin", "main"], seed);

      initGitRepo(app);
      const bareUrl = pathToFileURL(bare).href;
      addMount(app, { name: "ui", repo: bareUrl, from: "src", to: "vendor/ui" });

      // PR1 on graft/fix
      fs.writeFileSync(path.join(app, "vendor/ui/a.ts"), "export const a = 2;\n");
      pushMount(app, "ui", { branch: "graft/fix", commitMessage: "pr1", remote: true });

      // Simulate PR1 merged & deleted on remote, and main advances with b.ts = 2
      git(["fetch", "origin"], seed);
      git(["push", "origin", ":graft/fix"], seed);
      fs.writeFileSync(path.join(seed, "src/a.ts"), "export const a = 2;\n");
      fs.writeFileSync(path.join(seed, "src/b.ts"), "export const b = 2;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "v2"], seed);
      git(["push", "origin", "main"], seed);

      pullMount(app, "ui");
      fs.writeFileSync(path.join(app, "vendor/ui/a.ts"), "export const a = 3;\n");
      pushMount(app, "ui", { branch: "graft/fix", commitMessage: "pr2", remote: true });

      // Remote graft/fix MUST have branched off latest origin/main (b.ts = 2), NOT stale cache PR1 (b.ts = 1)!
      const bContent = git(["show", "refs/heads/graft/fix:src/b.ts"], bare);
      assert.match(bContent, /b = 2/);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R16-P0-3, P1-2: watch recovers manifest updates after transient dir-conflict clears and clears stale fileCommits on snapshot sync", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r16-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/b.bin"), Buffer.from([0x00, 0x01]));
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      // Trigger partial binary conflict so fileCommits["a.ts"] = c2 is populated
      fs.writeFileSync(path.join(app, "vendor/ui/b.bin"), Buffer.from([0x00, 0x99]));
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 2;\n");
      fs.writeFileSync(path.join(up, "src/b.bin"), Buffer.from([0x00, 0x02]));
      git(["add", "."], up);
      git(["commit", "-m", "c2"], up);
      pullMount(app, "ui");
      assert.ok(readManifest(app).mounts.ui.fileCommits?.["a.ts"]);
      // Resolve binary
      fs.writeFileSync(path.join(app, "vendor/ui/b.bin"), Buffer.from([0x00, 0x02]));

      // Consumer has non-empty directory vendor/ui/foo/local.ts
      fs.mkdirSync(path.join(app, "vendor/ui/foo"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/ui/foo/local.ts"), "export const l = 1;\n");

      handle = watchMounts(app, { mountName: "ui", pollIntervalMs: 60, updateManifest: true });
      // Upstream creates file src/foo -> dir-conflict
      fs.writeFileSync(path.join(up, "src/foo"), "upstream-file\n");
      await new Promise((r) => setTimeout(r, 180));
      // Upstream deletes src/foo and commits a = 3
      fs.unlinkSync(path.join(up, "src/foo"));
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 3;\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "c3"], up);
      const c3 = git(["rev-parse", "HEAD"], up);
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;

      const m = readManifest(app).mounts.ui;
      assert.equal(m.commit, c3);
      assert.equal(m.fileCommits, undefined, "stale fileCommits must be cleared on full watch snapshot sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R16-P0-4 & P1-8: detects NUL bytes beyond 4KB as binary and handles inline <?xml?><svg and quoted [ in DOCTYPE cleanly", () => {
    // P0-4: >4KB file with NUL bytes after byte 5000 must be detected as binary!
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r16-bin4k-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      const payload = Buffer.concat([Buffer.from("A".repeat(5000) + "\n"), Buffer.from([0x00, 0x00, 0x01, 0x02])]);
      fs.writeFileSync(path.join(up, "src/data.ts"), payload);
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      assert.deepEqual(fs.readFileSync(path.join(app, "vendor/ui/data.ts")), payload, "must NOT stamp provenance into >4KB NUL file");

      // Both sides edit -> clean binary conflict (never crashes git merge-file!)
      fs.writeFileSync(path.join(app, "vendor/ui/data.ts"), Buffer.concat([Buffer.from("B".repeat(5000) + "\n"), Buffer.from([0x00, 0x09])]));
      fs.writeFileSync(path.join(up, "src/data.ts"), Buffer.concat([Buffer.from("C".repeat(5000) + "\n"), Buffer.from([0x00, 0x08])]));
      git(["add", "."], up);
      git(["commit", "-m", "v2"], up);
      const pr = pullMount(app, "ui")[0];
      assert.deepEqual(pr.conflicts, ["data.ts"]);

      // P1-8a: <?xml...?><svg\n...> must NOT inject comment inside <svg ...> tag
      const inlineSvg = '<?xml version="1.0" encoding="UTF-8"?><svg\n  xmlns="http://www.w3.org/2000/svg"\n  viewBox="0 0 24 24">\n</svg>\n';
      const stampedInline = stampProvenanceHeader(inlineSvg, "icon.svg", { repo: "acme/i", sourceRelPath: "icon.svg", commit: "1234567890" });
      assert.equal(stampedInline, inlineSvg);

      // P1-8b: <!DOCTYPE doc [ <!ENTITY lb "["> ]> must stamp AFTER ]> and BEFORE <doc>
      const dtdXml = '<?xml version="1.0"?>\n<!DOCTYPE doc [\n  <!ENTITY lb "[">\n]>\n<doc>hello</doc>\n';
      const stampedDtd = stampProvenanceHeader(dtdXml, "doc.xml", { repo: "acme/i", sourceRelPath: "doc.xml", commit: "1234567890" });
      assert.ok(stampedDtd.indexOf("<!-- @graft-source") > stampedDtd.indexOf("]>"));
      assert.ok(stampedDtd.indexOf("<!-- @graft-source") < stampedDtd.indexOf("<doc>"));
      assert.equal(stripProvenanceHeader(stampedDtd, "doc.xml"), dtdXml);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R16-P1-1, P1-3, P1-4, P1-5, P1-6, P1-7 & P1-9: pushMount fileCommits, 3-way merge case-mismatch, file-at-mount.to broken check, deleted mount.from push, stale case-rename, Dir->File lock preservation, conflicted case-rename base, refs/heads/ ref, ./src from, and top-level unknown flag", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r16-p1-"));
    try {
      // P2 CLI: `graft --bogus` fails with exit 1
      const badTop = cli(["--bogus"], { cwd: root });
      assert.equal(badTop.status, 1);
      assert.match(badTop.stderr, /Unknown option "--bogus"/);

      // P1-1: pushMount while behind creates mount.fileCommits so subsequent 3-way merge uses C3 (no false conflict)
      const up1 = path.join(root, "up1");
      const app1 = path.join(root, "app1");
      initGitRepo(up1);
      initGitRepo(app1);
      fs.mkdirSync(path.join(up1, "src"), { recursive: true });
      fs.writeFileSync(path.join(up1, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up1);
      git(["commit", "-m", "c1"], up1);
      addMount(app1, { name: "ui", repo: "acme/up1", local: "../up1", from: "src", to: "vendor/ui", ref: "refs/heads/main" });

      // Upstream advances to c2 editing b.ts
      fs.writeFileSync(path.join(up1, "src/b.ts"), "export const b = 2;\n");
      git(["add", "."], up1);
      git(["commit", "-m", "c2"], up1);

      // Consumer adds 10-line newfile.ts and pushes directly (also validates P1-9a `ref: "refs/heads/main"`)!
      const tenLines = Array.from({ length: 10 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join("\n") + "\n";
      fs.writeFileSync(path.join(app1, "vendor/ui/newfile.ts"), tenLines);
      pushMount(app1, "ui", { commitMessage: "c3" });
      assert.ok(readManifest(app1).mounts.ui.fileCommits?.["newfile.ts"]);

      // Upstream edits line 1 (c4); consumer edits line 10 -> pullMount MUST merge cleanly with 0 conflicts!
      fs.writeFileSync(path.join(up1, "src/newfile.ts"), tenLines.replace("l1 = 1", "l1 = 100"));
      git(["add", "."], up1);
      git(["commit", "-m", "c4"], up1);
      const localNew = fs.readFileSync(path.join(app1, "vendor/ui/newfile.ts"), "utf8");
      fs.writeFileSync(path.join(app1, "vendor/ui/newfile.ts"), localNew.replace("l10 = 10", "l10 = 999"));
      const pr1 = pullMount(app1, "ui")[0];
      assert.deepEqual(pr1.conflicts, []);
      assert.match(fs.readFileSync(path.join(app1, "vendor/ui/newfile.ts"), "utf8"), /l1 = 100/);
      assert.match(fs.readFileSync(path.join(app1, "vendor/ui/newfile.ts"), "utf8"), /l10 = 999/);

      // P1-7a: Dir->File conflict preserves mount.files entry
      fs.rmSync(path.join(app1, "vendor/ui/b.ts"));
      fs.mkdirSync(path.join(app1, "vendor/ui/b.ts"), { recursive: true });
      fs.writeFileSync(path.join(app1, "vendor/ui/b.ts/local.ts"), "export const x = 1;\n");
      fs.writeFileSync(path.join(up1, "src/b.ts"), "export const b = 3;\n");
      git(["add", "."], up1);
      git(["commit", "-m", "c5"], up1);
      const prDir = pullMount(app1, "ui")[0];
      assert.ok(prDir.conflicts.includes("b.ts"));
      assert.ok(Object.hasOwn(readManifest(app1).mounts.ui.files, "b.ts"), "Dir->File conflict must preserve b.ts lock entry");
      fs.rmSync(path.join(app1, "vendor/ui/b.ts"), { recursive: true, force: true });
      pullMount(app1, "ui", { force: true });

      // P1-7b: Conflicted file Foo.ts case-renamed upstream to foo.ts preserves C1 base until resolved!
      fs.writeFileSync(path.join(up1, "src/Foo.ts"), tenLines);
      git(["add", "."], up1);
      git(["commit", "-m", "c6"], up1);
      pullMount(app1, "ui");
      fs.writeFileSync(path.join(app1, "vendor/ui/Foo.ts"), "<<<<<<< local\nx\n=======\ny\n>>>>>>> upstream\n");
      git(["mv", "src/Foo.ts", "src/_foo.ts"], up1);
      git(["mv", "src/_foo.ts", "src/foo.ts"], up1);
      fs.writeFileSync(path.join(up1, "src/foo.ts"), tenLines.replace("l10 = 10", "l10 = 555"));
      git(["add", "-A"], up1);
      git(["commit", "-m", "c7"], up1);
      const pConf1 = pullMount(app1, "ui")[0];
      assert.ok(pConf1.conflicts.includes("foo.ts"));
      // Resolve markers editing line 1 only -> Pull 2 MUST merge cleanly preserving l10 = 555!
      fs.writeFileSync(path.join(app1, "vendor/ui/Foo.ts"), tenLines.replace("l1 = 1", "l1 = 777"));
      const pConf2 = pullMount(app1, "ui")[0];
      assert.deepEqual(pConf2.conflicts, []);
      const finalFoo = fs.readFileSync(path.join(app1, "vendor/ui/foo.ts"), "utf8");
      assert.match(finalFoo, /l1 = 777/);
      assert.match(finalFoo, /l10 = 555/);

      // P1-3: 3-way merge on APFS with local dir case mismatch normalizes casing so checkMounts is clean
      fs.mkdirSync(path.join(up1, "src/components"), { recursive: true });
      fs.writeFileSync(path.join(up1, "src/components/Btn.ts"), tenLines);
      git(["add", "."], up1);
      git(["commit", "-m", "c8"], up1);
      pullMount(app1, "ui");
      if (process.platform === "darwin" || process.platform === "win32") {
        fs.renameSync(path.join(app1, "vendor/ui/components"), path.join(app1, "vendor/ui/_comp"));
        fs.renameSync(path.join(app1, "vendor/ui/_comp"), path.join(app1, "vendor/ui/Components"));
        const curBtn = fs.readFileSync(path.join(app1, "vendor/ui/Components/Btn.ts"), "utf8");
        fs.writeFileSync(path.join(app1, "vendor/ui/Components/Btn.ts"), curBtn.replace("l10 = 10", "l10 = 888"));
        fs.writeFileSync(path.join(up1, "src/components/Btn.ts"), tenLines.replace("l1 = 1", "l1 = 222"));
        git(["add", "."], up1);
        git(["commit", "-m", "c9"], up1);
        const pCaseMerge = pullMount(app1, "ui")[0];
        assert.deepEqual(pCaseMerge.conflicts, []);
        assert.ok(fs.readdirSync(path.join(app1, "vendor/ui")).includes("components"));
      }

      // P1-6: Upstream case-rename Foo -> foo blocks consumer deleting Foo without --force (stale check!)
      if (process.platform === "darwin" || process.platform === "win32") {
        fs.writeFileSync(path.join(up1, "src/CaseMe.ts"), "export const cm = 1;\n");
        git(["add", "."], up1);
        git(["commit", "-m", "c10"], up1);
        pullMount(app1, "ui");
        git(["mv", "src/CaseMe.ts", "src/_cm.ts"], up1);
        git(["mv", "src/_cm.ts", "src/caseme.ts"], up1);
        git(["commit", "-m", "c11"], up1);
        fs.unlinkSync(path.join(app1, "vendor/ui/CaseMe.ts"));
        assert.throws(() => pushMount(app1, "ui", { commitMessage: "del caseme" }), /newer changes|stale/i);
        pullMount(app1, "ui", { force: true });
      }

      // P1-4: checkMounts reports state "broken" (never ENOTDIR) when mount.to is replaced with a regular file
      fs.rmSync(path.join(app1, "vendor/ui"), { recursive: true, force: true });
      fs.writeFileSync(path.join(app1, "vendor/ui"), "not a dir\n");
      const brokenCheck = checkMounts(app1, { mountName: "ui" })[0];
      assert.equal(brokenCheck.state, "broken");

      // P1-5 & P1-9b: pushing deletion when mount.from was already deleted upstream does NOT crash git add pathspec,
      // and "./src" in graft.json works with case-rename direct push!
      const up2 = path.join(root, "up2");
      const app2 = path.join(root, "app2");
      initGitRepo(up2);
      initGitRepo(app2);
      fs.mkdirSync(path.join(up2, "src"), { recursive: true });
      fs.writeFileSync(path.join(up2, "src/Old.ts"), "export const o = 1;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "v1"], up2);
      addMount(app2, { name: "m", repo: "acme/up2", local: "../up2", from: "src", to: "vendor/m" });
      // Hand-edit from to "./src" (valid per manifest schema) and push case-rename Old.ts -> old.ts
      const rawMan = JSON.parse(fs.readFileSync(path.join(app2, "graft.json"), "utf8"));
      rawMan.mounts.m.from = "./src";
      fs.writeFileSync(path.join(app2, "graft.json"), JSON.stringify(rawMan, null, 2));
      fs.renameSync(path.join(app2, "vendor/m/Old.ts"), path.join(app2, "vendor/m/_o.ts"));
      fs.renameSync(path.join(app2, "vendor/m/_o.ts"), path.join(app2, "vendor/m/old.ts"));
      pushMount(app2, "m", { commitMessage: "rename old" });
      // Delete src/ both upstream and locally -> pushMount must succeed cleanly (no pathspec crash!)
      git(["rm", "-r", "src"], up2);
      git(["commit", "-m", "rm src"], up2);
      fs.unlinkSync(path.join(app2, "vendor/m/old.ts"));
      pushMount(app2, "m", { commitMessage: "rm local old" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 17 regressions", () => {
  it("R17-P0-1, P1-1, P1-2, P1-5 & P1-7: blocks case-colliding upstream push, deleted mount.from resurrection, empty CLI value flags, spaces in local folder name, and partial direct push deletion on File<->Dir error", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r17-a-"));
    try {
      // P1-2: CLI rejects empty string value flags (`--branch ""`, `--cwd ""`, `--local ""`)
      for (const args of [["push", "ui", "--branch", "", "--commit", "x"], ["check", "--cwd", ""], ["pull", "ui", "--local", ""]]) {
        const res = cli(args, { cwd: root });
        assert.equal(res.status, 1, `Expected exit 1 for ${args.join(" ")}`);
        assert.match(res.stderr, /requires a non-empty value/);
      }

      // P1-5: local folder with spaces and leading dash without --repo succeeds cleanly
      const spacedUp = path.join(root, "-Design System");
      const appSpaced = path.join(root, "app-spaced");
      fs.mkdirSync(path.join(spacedUp, "src"), { recursive: true });
      fs.writeFileSync(path.join(spacedUp, "src/a.ts"), "export const a = 1;\n");
      initGitRepo(appSpaced);
      addMount(appSpaced, { name: "ds", local: "../-Design System", from: "src", to: "vendor/ds" });
      assert.equal(readManifest(appSpaced).mounts.ds.repo, "Design-System");

      // P0-1: consumer adding `foo.ts` cannot overwrite upstream's `Foo.ts` without --force!
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/index.ts"), "export const v = 1;\n");
      fs.writeFileSync(path.join(up, "src/blocker"), "regular file\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui", exclude: ["blocker"] });

      fs.writeFileSync(path.join(up, "src/Foo.ts"), 'export const secret = "UPSTREAM_DATA";\n');
      git(["add", "."], up);
      git(["commit", "-m", "c2"], up);

      fs.writeFileSync(path.join(app, "vendor/ui/foo.ts"), 'export const consumer = "CLOBBERED";\n');
      assert.throws(() => pushMount(app, "ui", { commitMessage: "push foo" }), /newer changes|stale/i);
      assert.match(fs.readFileSync(path.join(up, "src/Foo.ts"), "utf8"), /UPSTREAM_DATA/);
      fs.unlinkSync(path.join(app, "vendor/ui/foo.ts"));

      // P1-7: direct push hitting File<->Dir collision leaves upstream working tree 100% untouched (no partial unlink of index.ts!)
      fs.unlinkSync(path.join(app, "vendor/ui/index.ts"));
      fs.mkdirSync(path.join(app, "vendor/ui/blocker"), { recursive: true });
      fs.writeFileSync(path.join(app, "vendor/ui/blocker/sub.ts"), "export const s = 1;\n");
      assert.throws(() => pushMount(app, "ui", { commitMessage: "fail atomic" }), /currently a regular file/);
      assert.ok(fs.existsSync(path.join(up, "src/index.ts")), "upstream src/index.ts must remain untouched on failed direct push");

      // P1-1: deleting mount.from upstream blocks consumer from silently resurrecting modified files without --force!
      fs.rmSync(path.join(app, "vendor/ui/blocker"), { recursive: true, force: true });
      pullMount(app, "ui", { force: true });
      git(["rm", "-r", "src"], up);
      git(["commit", "-m", "rm-src"], up);
      fs.writeFileSync(path.join(app, "vendor/ui/index.ts"), "export const v = 999;\n");
      assert.throws(() => pushMount(app, "ui", { commitMessage: "resurrect" }), /newer changes|stale/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R17-P1-3, P1-4 & P1-6: preserves 3-way base across pure case-rename + deferred conflict, preserves lock entry on Step-3 dir-case blocker, and removes nested entries on force non-Git Dir->File watch swap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r17-b-"));
    let handle = null;
    try {
      // P1-3: pure case-rename of locally-edited file alongside deferred binary conflict preserves C2 base for Pull 2
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/sub"), { recursive: true });
      const fiveLines = "L1=base\nL2\nL3\nL4\nL5=base\n";
      fs.writeFileSync(path.join(up, "src/Foo.ts"), fiveLines);
      fs.writeFileSync(path.join(up, "src/sub/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/logo.bin"), Buffer.from([0x00, 0x01]));
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      fs.writeFileSync(path.join(app, "vendor/ui/Foo.ts"), fiveLines.replace("L1=base", "L1=LOCAL"));
      fs.writeFileSync(path.join(app, "vendor/ui/logo.bin"), Buffer.from([0x00, 0x99]));
      git(["mv", "src/Foo.ts", "src/_f.ts"], up);
      git(["mv", "src/_f.ts", "src/foo.ts"], up);
      fs.writeFileSync(path.join(up, "src/logo.bin"), Buffer.from([0x00, 0x02]));
      git(["add", "-A"], up);
      git(["commit", "-m", "c2"], up);

      const p1 = pullMount(app, "ui")[0];
      assert.deepEqual(p1.conflicts, ["logo.bin"]);
      assert.ok(readManifest(app).mounts.ui.fileCommits?.["foo.ts"]);

      // Resolve logo.bin; upstream c3 edits L5 -> Pull 2 MUST cleanly 3-way merge L1=LOCAL + L5=UPSTREAM!
      fs.writeFileSync(path.join(app, "vendor/ui/logo.bin"), Buffer.from([0x00, 0x02]));
      fs.writeFileSync(path.join(up, "src/foo.ts"), fiveLines.replace("L5=base", "L5=UPSTREAM"));
      git(["add", "."], up);
      git(["commit", "-m", "c3"], up);
      const p2 = pullMount(app, "ui")[0];
      assert.deepEqual(p2.conflicts, []);
      const finalFoo = fs.readFileSync(path.join(app, "vendor/ui/foo.ts"), "utf8");
      assert.match(finalFoo, /L1=LOCAL/);
      assert.match(finalFoo, /L5=UPSTREAM/);

      // P1-4: Step 3 caseMismatchRel dir-blocker on APFS preserves mount.files["sub/a.ts"]!
      if (process.platform === "darwin" || process.platform === "win32") {
        fs.renameSync(path.join(app, "vendor/ui/sub"), path.join(app, "vendor/ui/_sub"));
        fs.renameSync(path.join(app, "vendor/ui/_sub"), path.join(app, "vendor/ui/Sub"));
        fs.writeFileSync(path.join(app, "vendor/ui/Sub/local.ts"), "export const keep = 1;\n");
        fs.writeFileSync(path.join(up, "src/sub/a.ts"), "export const a = 2;\n");
        git(["add", "."], up);
        git(["commit", "-m", "c4"], up);
        const pBlocked = pullMount(app, "ui")[0];
        assert.ok(pBlocked.conflicts.includes("sub/a.ts"));
        assert.ok(Object.hasOwn(readManifest(app).mounts.ui.files, "sub/a.ts"));
      }

      // P1-6: force non-Git watch Dir->File swap cleans nested `foo/a.ts` from graft.json!
      const ngUp = path.join(root, "ng-up");
      const ngApp = path.join(root, "ng-app");
      fs.mkdirSync(path.join(ngUp, "src/foo"), { recursive: true });
      fs.writeFileSync(path.join(ngUp, "src/foo/a.ts"), "export const a = 1;\n");
      initGitRepo(ngApp);
      addMount(ngApp, { name: "ng", repo: "acme/ng", local: "../ng-up", from: "src", to: "vendor/ng" });

      fs.rmSync(path.join(ngUp, "src/foo"), { recursive: true, force: true });
      fs.writeFileSync(path.join(ngUp, "src/foo"), "export const foo = 1;\n");

      handle = watchMounts(ngApp, { mountName: "ng", force: true, updateManifest: true, pollIntervalMs: 50 });
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;

      assert.equal(Object.hasOwn(readManifest(ngApp).mounts.ng.files, "foo/a.ts"), false);
      assert.equal(checkMounts(ngApp, { mountName: "ng" })[0].state, "in-sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 18 regressions", () => {
  it("R18-P0-1, P1-1 & P1-4: empty subdirs block dir case-renames cleanly in pull/push/watch, new files reject mismatched ancestor dirs on APFS, and watchMounts closes started watchers on multi-mount startup failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r18-a-"));
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components/Sub"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/Components/Sub/a.ts"), "export const a = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);
      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });

      if (process.platform === "darwin" || process.platform === "win32") {
        // P0-1 (pull): empty subdir `Components/empty/` blocks rename cleanly without mutating disk!
        fs.mkdirSync(path.join(app, "vendor/ui/Components/empty"), { recursive: true });
        git(["mv", "src/Components", "src/_c"], up);
        git(["mv", "src/_c", "src/components"], up);
        git(["mv", "src/components/Sub", "src/components/_s"], up);
        git(["mv", "src/components/_s", "src/components/sub"], up);
        fs.writeFileSync(path.join(up, "src/components/sub/a.ts"), "export const a = 2;\n");
        git(["add", "-A"], up);
        git(["commit", "-m", "v2"], up);

        const p1 = pullMount(app, "ui")[0];
        assert.ok(p1.conflicts.includes("components/sub/a.ts"));
        assert.ok(fs.readdirSync(path.join(app, "vendor/ui/Components")).includes("Sub"), "Sub/ must NOT be renamed while blocked!");
        const p2 = pullMount(app, "ui")[0];
        assert.ok(p2.conflicts.includes("components/sub/a.ts"), "Pull 2 must STILL report conflict while empty/ exists!");

        // P1-1: brand-new upstream file under `components/new.ts` must NOT silently write into `Components/new.ts`!
        fs.writeFileSync(path.join(up, "src/components/new.ts"), "export const n = 1;\n");
        git(["add", "."], up);
        git(["commit", "-m", "v3"], up);
        const p3 = pullMount(app, "ui")[0];
        assert.ok(p3.conflicts.includes("components/new.ts"));
        assert.equal(fs.existsSync(path.join(app, "vendor/ui/Components/new.ts")), false);

        // Remove empty/ blocker -> watch/pull recovers cleanly!
        fs.rmdirSync(path.join(app, "vendor/ui/Components/empty"));
        const p4 = pullMount(app, "ui")[0];
        assert.deepEqual(p4.conflicts, []);
        assert.equal(checkMounts(app, { mountName: "ui" })[0].state, "in-sync");

        // P0-1 (push): empty subdir in upstream blocks direct case-rename atomically without mutating git index!
        fs.mkdirSync(path.join(up, "src/components/empty"), { recursive: true });
        fs.renameSync(path.join(app, "vendor/ui/components"), path.join(app, "vendor/ui/_c"));
        fs.renameSync(path.join(app, "vendor/ui/_c"), path.join(app, "vendor/ui/Components"));
        assert.throws(() => pushMount(app, "ui", { commitMessage: "push blocked" }), /case-only directory rename/i);
        assert.equal(git(["status", "--porcelain"], up), "", "upstream git index must remain 100% clean on rejected push");
        fs.rmdirSync(path.join(up, "src/components/empty"));
        fs.renameSync(path.join(app, "vendor/ui/Components"), path.join(app, "vendor/ui/_c"));
        fs.renameSync(path.join(app, "vendor/ui/_c"), path.join(app, "vendor/ui/components"));
      }

      // P1-4: watchMounts cleans up mount 1's interval/watcher when mount 2 fails during startup!
      const up2 = path.join(root, "up2");
      initGitRepo(up2);
      fs.mkdirSync(path.join(up2, "src"), { recursive: true });
      fs.writeFileSync(path.join(up2, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "init"], up2);
      addMount(app, { name: "m2", repo: "acme/up2", local: "../up2", from: "src", to: "vendor/m2" });
      fs.rmSync(path.join(up2, "src"), { recursive: true, force: true });

      const leakedEvents: WatchEvent[] = [];
      assert.throws(
        () => watchMounts(app, { pollIntervalMs: 40, onEvent: (ev) => leakedEvents.push(ev) }),
        /Source directory does not exist/,
      );
      const watchTarget =
        process.platform === "darwin" || process.platform === "win32"
          ? "src/components/sub/a.ts"
          : "src/Components/Sub/a.ts";
      fs.writeFileSync(path.join(up, watchTarget), "export const a = 999;\n");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(leakedEvents.some((e) => e.type === "synced"), false, "mount 1 watcher must be closed when mount 2 fails!");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R18-P0-2, P1-2 & P1-3: direct local --repo detects master default branch, case-changing File<->Dir pushes succeed without --force, and multi-@ SSH hostnames are rejected", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r18-b-"));
    try {
      // P2: multi-@ SSH URL with leading-dash hostname blocked
      assert.throws(
        () => addMount(root, { name: "badssh", repo: "ssh://a@b@-V/repo", from: "src", to: "vendor/x" }),
        /Unsafe SSH hostname/,
      );

      // P1-3: direct local path in `--repo` detects `master` branch locally without hitting GitHub!
      const upMaster = path.join(root, "up-master");
      const appMaster = path.join(root, "app-master");
      initGitRepo(upMaster, "master");
      initGitRepo(appMaster);
      fs.mkdirSync(path.join(upMaster, "src"), { recursive: true });
      fs.writeFileSync(path.join(upMaster, "src/Foo"), "file-v1\n");
      git(["add", "."], upMaster);
      git(["commit", "-m", "init-master"], upMaster);

      addMount(appMaster, { name: "ui", repo: upMaster, from: "src", to: "vendor/ui" });
      assert.equal(readManifest(appMaster).mounts.ui.ref, "master");

      // P1-2 (File -> Dir with case change: Foo -> foo/bar.ts) without --force!
      fs.unlinkSync(path.join(appMaster, "vendor/ui/Foo"));
      fs.mkdirSync(path.join(appMaster, "vendor/ui/foo"), { recursive: true });
      fs.writeFileSync(path.join(appMaster, "vendor/ui/foo/bar.ts"), "export const bar = 1;\n");
      pushMount(appMaster, "ui", { commitMessage: "file-to-dir" });
      assert.ok(fs.existsSync(path.join(upMaster, "src/foo/bar.ts")));

      // P1-2 (Dir -> File with case change: foo/bar.ts -> Foo) without --force!
      fs.rmSync(path.join(appMaster, "vendor/ui/foo"), { recursive: true, force: true });
      fs.writeFileSync(path.join(appMaster, "vendor/ui/Foo"), "back-to-file\n");
      pushMount(appMaster, "ui", { commitMessage: "dir-to-file" });
      assert.ok(fs.lstatSync(path.join(upMaster, "src/Foo")).isFile());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 19 regressions", () => {
  it("R19-P1-1: watch defers new files under mismatched-case ancestor dirs and recovers completely once blocker is removed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r19-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/Components/a.ts"), "export const a = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "v1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui" });
      fs.writeFileSync(path.join(app, "vendor/ui/Components/local.txt"), "blocker\n");

      handle = watchMounts(app, { mountName: "ui", pollIntervalMs: 60, updateManifest: true });

      git(["mv", "src/Components", "src/_c"], up);
      git(["mv", "src/_c", "src/components"], up);
      fs.writeFileSync(path.join(up, "src/components/b.ts"), "export const b = 1;\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "v2"], up);
      await new Promise((r) => setTimeout(r, 240));

      if (process.platform === "darwin" || process.platform === "win32") {
        assert.equal(fs.existsSync(path.join(app, "vendor/ui/Components/b.ts")), false, "must NOT write b.ts into Components/ while blocked");
      }

      // Delete blocker -> watch MUST cleanly rename Components/ -> components/ AND write components/b.ts!
      fs.unlinkSync(path.join(app, "vendor/ui/Components/local.txt"));
      await new Promise((r) => setTimeout(r, 300));
      handle.close();
      handle = null;

      assert.ok(fs.readdirSync(path.join(app, "vendor/ui")).includes("components"));
      assert.ok(fs.existsSync(path.join(app, "vendor/ui/components/a.ts")));
      assert.ok(fs.existsSync(path.join(app, "vendor/ui/components/b.ts")));
      assert.equal(checkMounts(app, { mountName: "ui" })[0].state, "in-sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R19-P1-2, P1-3, P1-4, P1-5 & P2: rejects mismatched-case ancestor dir on push, fixes --force case-colliding push casing, atomic empty-subdir Dir->File push guard, modify/delete + case-rename base preservation, and rejects Object.prototype command names", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r19-eng-"));
    try {
      // P2: `graft toString --json` returns crisp unknown command error (not `allowed.has is not a function`)
      const badCmd = cli(["toString", "--json"], { cwd: root });
      assert.equal(badCmd.status, 1);
      assert.match(badCmd.stderr, /Unknown command: toString/);

      // P1-2 & P1-3: mismatched-case ancestor dir rejected on push; `--force` case-colliding push commits exact new casing!
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/Components"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/index.ts"), "export const idx = 1;\n");
      fs.writeFileSync(path.join(up, "src/Components/a.test.ts"), "export const t = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);

      addMount(app, { name: "ui", repo: "acme/up", local: "../up", from: "src", to: "vendor/ui", exclude: ["**/*.test.*"] });

      if (process.platform === "darwin" || process.platform === "win32") {
        // P1-2: pushing `components/Button.tsx` when upstream has `src/Components/a.test.ts` must fail cleanly!
        fs.mkdirSync(path.join(app, "vendor/ui/components"), { recursive: true });
        fs.writeFileSync(path.join(app, "vendor/ui/components/Button.tsx"), "export const B = 1;\n");
        assert.throws(() => pushMount(app, "ui", { commitMessage: "add Button" }), /different casing/i);
        fs.rmSync(path.join(app, "vendor/ui/components"), { recursive: true, force: true });

        // P1-3: `--force` push of `foo.ts` replacing upstream `Foo.ts` commits `src/foo.ts` (NOT `src/Foo.ts`) and stays in-sync!
        fs.writeFileSync(path.join(up, "src/Foo.ts"), "export const v = 'old';\n");
        git(["add", "."], up);
        git(["commit", "-m", "c2"], up);
        fs.writeFileSync(path.join(app, "vendor/ui/foo.ts"), "export const v = 'new';\n");
        pushMount(app, "ui", { commitMessage: "force foo.ts", force: true });
        const lsFiles = git(["ls-files", "src"], up).split(/\r?\n/);
        assert.ok(lsFiles.includes("src/foo.ts"), `Expected src/foo.ts in git ls-files, got ${lsFiles.join(",")}`);
        assert.ok(!lsFiles.includes("src/Foo.ts"), `Expected src/Foo.ts removed from git ls-files, got ${lsFiles.join(",")}`);
      }

      // P1-4: Direct Dir->File push when upstream dir has empty subdir fails atomically without mutating git index or disk!
      const up4 = path.join(root, "up4");
      const app4 = path.join(root, "app4");
      initGitRepo(up4);
      initGitRepo(app4);
      fs.mkdirSync(path.join(up4, "src/foo"), { recursive: true });
      fs.writeFileSync(path.join(up4, "src/foo/a.ts"), "export const a = 1;\n");
      git(["add", "."], up4);
      git(["commit", "-m", "v1"], up4);
      addMount(app4, { name: "m", repo: "acme/up4", local: "../up4", from: "src", to: "vendor/m" });
      fs.mkdirSync(path.join(up4, "src/foo/empty"), { recursive: true });
      fs.rmSync(path.join(app4, "vendor/m/foo"), { recursive: true, force: true });
      fs.writeFileSync(path.join(app4, "vendor/m/foo"), "now-a-file\n");
      assert.throws(() => pushMount(app4, "m", { commitMessage: "dir-to-file" }), /still contains files/);
      assert.equal(fs.existsSync(path.join(up4, "src/foo/a.ts")), true);
      assert.equal(git(["status", "--porcelain"], up4), "");

      // P1-5: Modify/delete conflict + case-only rename preserves C1:A.txt base so Pull 2 merges cleanly!
      const up5 = path.join(root, "up5");
      const app5 = path.join(root, "app5");
      initGitRepo(up5);
      initGitRepo(app5);
      fs.mkdirSync(path.join(up5, "src"), { recursive: true });
      fs.writeFileSync(path.join(up5, "src/A.txt"), "line1\nline2\nline3\nline4\nline5\n");
      git(["add", "."], up5);
      git(["commit", "-m", "c1"], up5);
      addMount(app5, { name: "m", repo: "acme/up5", local: "../up5", from: "src", to: "vendor/m" });

      fs.unlinkSync(path.join(app5, "vendor/m/A.txt"));
      git(["mv", "src/A.txt", "src/_a.txt"], up5);
      git(["mv", "src/_a.txt", "src/a.txt"], up5);
      fs.writeFileSync(path.join(up5, "src/a.txt"), "line1\nline2\nline3\nline4\nUPSTREAM5\n");
      git(["add", "-A"], up5);
      git(["commit", "-m", "c2"], up5);

      const p1 = pullMount(app5, "m")[0];
      assert.deepEqual(p1.conflicts, ["a.txt"]);
      assert.ok(Object.hasOwn(readManifest(app5).mounts.m.files, "A.txt"));

      fs.writeFileSync(path.join(app5, "vendor/m/a.txt"), "LOCAL1\nline2\nline3\nline4\nline5\n");
      const p2 = pullMount(app5, "m")[0];
      assert.deepEqual(p2.conflicts, []);
      assert.deepEqual(p2.merged, ["a.txt"]);
      const mergedA = fs.readFileSync(path.join(app5, "vendor/m/a.txt"), "utf8");
      assert.match(mergedA, /LOCAL1/);
      assert.match(mergedA, /UPSTREAM5/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 20 regressions", () => {
  it("R20-P0-1 & P1-1: rejects direct local push when origin/<ref> is ahead of local <ref>, and fresh remote-cache push --branch <tracked-ref> --remote succeeds", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r20-git-"));
    try {
      // P0-1: Direct local push must fail fast when origin/main is ahead of local main!
      const bare = path.join(root, "origin.git");
      const up = path.join(root, "up");
      const up2 = path.join(root, "up2");
      const cons = path.join(root, "cons");
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(up);
      git(["remote", "add", "origin", bare], up);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      const c1 = git(["rev-parse", "HEAD"], up);
      git(["push", "-u", "origin", "main"], up);

      initGitRepo(cons);
      addMount(cons, { name: "m", repo: pathToFileURL(bare).href, local: "../up", from: "src", to: "vendor/m" });

      // Teammate pushes c2 (b = 2) to bare origin; local `up` fetches but does NOT pull!
      git(["clone", bare, up2], root);
      git(["config", "user.email", "t@example.com"], up2);
      git(["config", "user.name", "T"], up2);
      fs.writeFileSync(path.join(up2, "src/b.ts"), "export const b = 2;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "c2"], up2);
      git(["push", "origin", "main"], up2);
      git(["fetch", "origin"], up);

      // Consumer pulls c2 (b = 2), edits a = 99, then attempts direct local push without --branch
      pullMount(cons, "m");
      assert.match(fs.readFileSync(path.join(cons, "vendor/m/b.ts"), "utf8"), /b = 2/);
      fs.writeFileSync(path.join(cons, "vendor/m/a.ts"), "export const a = 99;\n");

      assert.throws(
        () => pushMount(cons, "m", { commitMessage: "fix a" }),
        /has commits not present/i,
      );
      // Local up HEAD must stay untouched at c1, and next pull must NOT revert b.ts to 1!
      assert.equal(git(["rev-parse", "HEAD"], up), c1);
      pullMount(cons, "m");
      assert.match(fs.readFileSync(path.join(cons, "vendor/m/b.ts"), "utf8"), /b = 2/);

      // P1-1: Fresh remote-cache push --branch main --remote succeeds (cloneRefIntoCache detaches HEAD!)
      const consRemote = path.join(root, "cons-remote");
      const freshCache = path.join(root, "fresh-cache");
      initGitRepo(consRemote);
      const origCache = process.env.GRAFT_CACHE_DIR;
      process.env.GRAFT_CACHE_DIR = freshCache;
      try {
        addMount(consRemote, { name: "r", repo: pathToFileURL(bare).href, from: "src", to: "vendor/r", ref: "main" });
        fs.writeFileSync(path.join(consRemote, "vendor/r/a.ts"), "export const a = 42;\n");
        const pushed = pushMount(consRemote, "r", {
          branch: "main",
          commitMessage: "direct remote push to tracked ref",
          remote: true,
        });
        assert.equal(pushed[0].remotePushed, true);
        git(["fetch", "origin"], up);
        assert.match(git(["show", "origin/main:src/a.ts"], up), /a = 42/);
      } finally {
        if (origCache === undefined) delete process.env.GRAFT_CACHE_DIR;
        else process.env.GRAFT_CACHE_DIR = origCache;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R20-P1-2, P1-3, P1-4, P1-6 & P1-7: --force File<->Dir & modified case-rename push, deferred case-rename lock preservation, initialAdd mismatched-case ancestor guard, and Step 2 keptLocal fileCommits base preservation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r20-eng-"));
    try {
      // P1-2: --force File->Dir AND Dir->File direct push commits cleanly (no git commit --only crash)
      const up2 = path.join(root, "up2");
      const app2 = path.join(root, "app2");
      initGitRepo(up2);
      initGitRepo(app2);
      fs.mkdirSync(path.join(up2, "src/dirswap"), { recursive: true });
      fs.writeFileSync(path.join(up2, "src/bar"), "file-bar\n");
      fs.writeFileSync(path.join(up2, "src/dirswap/inner.ts"), "export const inner = 1;\n");
      fs.writeFileSync(path.join(up2, "src/keep.ts"), "export const keep = 1;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "v1"], up2);
      addMount(app2, {
        name: "m",
        repo: "acme/up2",
        local: "../up2",
        from: "src",
        to: "vendor/m",
        exclude: ["bar", "dirswap/**"],
      });

      // Consumer creates File->Dir (`bar/sub.ts`) and Dir->File (`dirswap`)
      fs.mkdirSync(path.join(app2, "vendor/m/bar"), { recursive: true });
      fs.writeFileSync(path.join(app2, "vendor/m/bar/sub.ts"), "export const sub = 1;\n");
      fs.writeFileSync(path.join(app2, "vendor/m/dirswap"), "now-a-file\n");
      pushMount(app2, "m", { force: true, commitMessage: "force file<->dir swaps" });
      assert.equal(git(["status", "--porcelain"], up2), "");
      const ls2 = git(["ls-files", "src"], up2).split(/\r?\n/);
      assert.ok(ls2.includes("src/bar/sub.ts"));
      assert.ok(!ls2.includes("src/bar"));
      assert.ok(ls2.includes("src/dirswap"));
      assert.ok(!ls2.includes("src/dirswap/inner.ts"));

      // P1-3: --force push on a `modified` file that was case-renamed upstream (`Foo.ts -> foo.ts`) commits cleanly!
      if (process.platform === "darwin" || process.platform === "win32") {
        const up3 = path.join(root, "up3");
        const app3 = path.join(root, "app3");
        initGitRepo(up3);
        initGitRepo(app3);
        fs.mkdirSync(path.join(up3, "src"), { recursive: true });
        fs.writeFileSync(path.join(up3, "src/Foo.ts"), "export const x = 1;\n");
        git(["add", "."], up3);
        git(["commit", "-m", "c1"], up3);
        addMount(app3, { name: "m", repo: "acme/up3", local: "../up3", from: "src", to: "vendor/m" });

        git(["mv", "src/Foo.ts", "src/_f.ts"], up3);
        git(["mv", "src/_f.ts", "src/foo.ts"], up3);
        git(["commit", "-m", "c2"], up3);

        fs.writeFileSync(path.join(app3, "vendor/m/Foo.ts"), "export const x = 2;\n");
        pushMount(app3, "m", { force: true, commitMessage: "force modified Foo.ts" });
        assert.equal(git(["status", "--porcelain"], up3), "");
        const ls3 = git(["ls-files", "src"], up3).split(/\r?\n/);
        assert.ok(ls3.includes("src/Foo.ts"));
        assert.ok(!ls3.includes("src/foo.ts"));
      }

      // P1-4: Deferred Dir->File conflict on a case-renamed file (`Foo.ts -> foo.ts`) preserves old key so Pull 2 cleanly 3-way merges!
      const up4 = path.join(root, "up4");
      const app4 = path.join(root, "app4");
      initGitRepo(up4);
      initGitRepo(app4);
      fs.mkdirSync(path.join(up4, "src"), { recursive: true });
      fs.writeFileSync(path.join(up4, "src/Foo.ts"), "line1\nline2\nline3\nline4\nline5\n");
      git(["add", "."], up4);
      git(["commit", "-m", "c1"], up4);
      addMount(app4, { name: "m", repo: "acme/up4", local: "../up4", from: "src", to: "vendor/m" });

      git(["mv", "src/Foo.ts", "src/_f.ts"], up4);
      git(["mv", "src/_f.ts", "src/foo.ts"], up4);
      fs.writeFileSync(path.join(up4, "src/foo.ts"), "line1\nline2\nline3\nline4\nline5-up\n");
      git(["add", "-A"], up4);
      git(["commit", "-m", "c2"], up4);

      fs.unlinkSync(path.join(app4, "vendor/m/Foo.ts"));
      fs.mkdirSync(path.join(app4, "vendor/m/foo.ts"), { recursive: true });
      fs.writeFileSync(path.join(app4, "vendor/m/foo.ts/child.ts"), "child\n");

      const p1 = pullMount(app4, "m")[0];
      assert.deepEqual(p1.conflicts, ["foo.ts"]);
      assert.ok(Object.hasOwn(readManifest(app4).mounts.m.files, "Foo.ts"));

      fs.rmSync(path.join(app4, "vendor/m/foo.ts"), { recursive: true, force: true });
      fs.writeFileSync(path.join(app4, "vendor/m/foo.ts"), "line1-local\nline2\nline3\nline4\nline5\n");
      const p2 = pullMount(app4, "m")[0];
      assert.deepEqual(p2.conflicts, []);
      assert.deepEqual(p2.merged, ["foo.ts"]);
      const merged4 = fs.readFileSync(path.join(app4, "vendor/m/foo.ts"), "utf8");
      assert.match(merged4, /line1-local/);
      assert.match(merged4, /line5-up/);

      // P1-6: `graft add` fails cleanly (non-zero & rolls back graft.json) on mismatched-case ancestor dir!
      if (process.platform === "darwin" || process.platform === "win32") {
        const up6 = path.join(root, "up6");
        const app6 = path.join(root, "app6");
        initGitRepo(up6);
        initGitRepo(app6);
        fs.mkdirSync(path.join(up6, "src/components"), { recursive: true });
        fs.writeFileSync(path.join(up6, "src/components/a.ts"), "export const a = 1;\n");
        git(["add", "."], up6);
        git(["commit", "-m", "c1"], up6);
        fs.mkdirSync(path.join(app6, "vendor/m/Components"), { recursive: true });
        fs.writeFileSync(path.join(app6, "vendor/m/Components/local.ts"), "keep\n");

        const res6 = cli(["add", "m", "--local", "../up6", "--from", "src", "--to", "vendor/m"], { cwd: app6 });
        assert.notEqual(res6.status, 0);
        assert.match(res6.stderr, /different casing/i);
        assert.equal(fs.existsSync(path.join(app6, "graft.json")), false);
      }

      // P1-7: Step 2 keptLocal preserves per-file base commit across upstream deletion + re-add -> clean 3-way merge!
      const up7 = path.join(root, "up7");
      const app7 = path.join(root, "app7");
      initGitRepo(up7);
      initGitRepo(app7);
      fs.mkdirSync(path.join(up7, "src"), { recursive: true });
      fs.writeFileSync(path.join(up7, "src/a.ts"), "line1\nline2\nline3\nline4\nline5\n");
      fs.writeFileSync(path.join(up7, "src/other.ts"), "export const o = 1;\n");
      git(["add", "."], up7);
      git(["commit", "-m", "c1"], up7);
      addMount(app7, { name: "m", repo: "acme/up7", local: "../up7", from: "src", to: "vendor/m" });

      fs.writeFileSync(path.join(app7, "vendor/m/a.ts"), "line1-local\nline2\nline3\nline4\nline5\n");
      fs.unlinkSync(path.join(up7, "src/a.ts"));
      git(["add", "-A"], up7);
      git(["commit", "-m", "c2 delete a.ts"], up7);

      const pullDel = pullMount(app7, "m")[0];
      assert.deepEqual(pullDel.keptLocal, ["a.ts"]);
      assert.ok(readManifest(app7).mounts.m.fileCommits?.["a.ts"], "must retain c1 base commit for keptLocal a.ts");

      // Upstream reverts deletion / re-adds a.ts with line5 edit at c3 -> Pull 2 MUST cleanly 3-way merge!
      fs.writeFileSync(path.join(up7, "src/a.ts"), "line1\nline2\nline3\nline4\nline5-up\n");
      git(["add", "-A"], up7);
      git(["commit", "-m", "c3 re-add a.ts"], up7);

      const pullReadd = pullMount(app7, "m")[0];
      assert.deepEqual(pullReadd.conflicts, []);
      assert.deepEqual(pullReadd.merged, ["a.ts"]);
      const merged7 = fs.readFileSync(path.join(app7, "vendor/m/a.ts"), "utf8");
      assert.match(merged7, /line1-local/);
      assert.match(merged7, /line5-up/);
      assert.equal(readManifest(app7).mounts.m.fileCommits, undefined);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R20-P1-5: watch --update-manifest deletes previously-skipped dirty upstream-deleted file once reverted clean and flushes graft.json", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r20-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      addMount(app, { name: "m", repo: "acme/up", local: "../up", from: "src", to: "vendor/m" });
      const origAContent = fs.readFileSync(path.join(app, "vendor/m/a.ts"), "utf8");

      handle = watchMounts(app, { mountName: "m", pollIntervalMs: 50, updateManifest: true });

      // Consumer dirties a.ts; upstream deletes a.ts (c2) -> watch skips deletion
      fs.writeFileSync(path.join(app, "vendor/m/a.ts"), "export const a = 999;\n");
      fs.unlinkSync(path.join(up, "src/a.ts"));
      git(["add", "-A"], up);
      git(["commit", "-m", "c2 delete a"], up);
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(fs.existsSync(path.join(app, "vendor/m/a.ts")), true);

      // Consumer reverts a.ts to clean; upstream edits b.ts (c3) -> watch MUST delete a.ts and flush graft.json to c3!
      fs.writeFileSync(path.join(app, "vendor/m/a.ts"), origAContent);
      fs.writeFileSync(path.join(up, "src/b.ts"), "export const b = 2;\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "c3 update b"], up);
      const c3 = git(["rev-parse", "HEAD"], up);
      await new Promise((r) => setTimeout(r, 280));
      handle.close();
      handle = null;

      assert.equal(fs.existsSync(path.join(app, "vendor/m/a.ts")), false);
      assert.equal(readManifest(app).mounts.m.commit, c3);
      assert.equal(checkMounts(app, { mountName: "m" })[0].state, "in-sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("blind-audit Round 21 regressions", () => {
  it("R21-P0-1, P0-2, P0-3 & P0-4: bare local repo isolation, .gitignore push rejection, exact-path --force commit (no secret leak), and exact-case removeMount --delete-files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r21-p0-"));
    try {
      // P0-1: Local bare repo (--repo /path/to/bare.git) reads cleanly via worktree (zero .git leaks!),
      // rejects direct non-worktree push, and succeeds on --branch --commit worktree push!
      const src = path.join(root, "src");
      const bare = path.join(root, "bare.git");
      const consBare = path.join(root, "cons-bare");
      initGitRepo(src);
      fs.mkdirSync(path.join(src, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(src, "pkg/hello.ts"), "export const hi = 1;\n");
      git(["add", "."], src);
      git(["commit", "-m", "init"], src);
      git(["clone", "--bare", src, bare], root);

      initGitRepo(consBare);
      addMount(consBare, { name: "ui", repo: bare, from: "pkg", to: "vendor/ui" });
      assert.ok(fs.existsSync(path.join(consBare, "vendor/ui/hello.ts")));
      assert.equal(fs.existsSync(path.join(consBare, "vendor/ui/HEAD")), false);

      // Even from: "." must NOT leak Git internals (HEAD, config, objects)
      const consDot = path.join(root, "cons-dot");
      initGitRepo(consDot);
      addMount(consDot, { name: "all", repo: bare, from: ".", to: "vendor/all" });
      assert.ok(fs.existsSync(path.join(consDot, "vendor/all/pkg/hello.ts")));
      assert.equal(fs.existsSync(path.join(consDot, "vendor/all/HEAD")), false);
      assert.equal(fs.existsSync(path.join(consDot, "vendor/all/config")), false);

      // Direct non-worktree push into bare repo must be refused without mutating bare dir!
      fs.writeFileSync(path.join(consBare, "vendor/ui/new.ts"), "export const n = 1;\n");
      assert.throws(() => pushMount(consBare, "ui", { commitMessage: "direct" }), /bare Git repository/i);
      assert.equal(fs.existsSync(path.join(bare, "pkg/new.ts")), false);
      // Isolated --branch --commit worktree push into bare repo succeeds!
      const barePushed = pushMount(consBare, "ui", { branch: "graft/bare-fix", commitMessage: "worktree push" });
      assert.equal(barePushed[0].committed, true);
      assert.match(git(["show", "graft/bare-fix:pkg/new.ts"], bare), /n = 1/);

      // P0-2: Upstream `.gitignore` blocking consumer-added file must fail loudly (never silently drop or lie committed: true!)
      const up2 = path.join(root, "up2");
      const cons2 = path.join(root, "cons2");
      initGitRepo(up2);
      initGitRepo(cons2);
      fs.mkdirSync(path.join(up2, "src"), { recursive: true });
      fs.writeFileSync(path.join(up2, ".gitignore"), "build/\n*.log\n");
      fs.writeFileSync(path.join(up2, "src/a.ts"), "export const a = 1;\n");
      git(["add", "."], up2);
      git(["commit", "-m", "c1"], up2);
      addMount(cons2, { name: "ui", repo: "acme/up2", local: "../up2", from: "src", to: "vendor/ui" });

      fs.mkdirSync(path.join(cons2, "vendor/ui/build"), { recursive: true });
      fs.writeFileSync(path.join(cons2, "vendor/ui/build/gen.ts"), "export const g = 1;\n");
      fs.writeFileSync(path.join(cons2, "vendor/ui/a.ts"), "export const a = 2;\n");
      assert.throws(() => pushMount(cons2, "ui", { commitMessage: "mixed ignored" }), /\.gitignore/i);
      assert.equal(git(["status", "--porcelain"], up2), "");
      assert.throws(
        () => pushMount(cons2, "ui", { branch: "graft/ignored", commitMessage: "branch ignored" }),
        /\.gitignore/i,
      );

      // P0-3: `pushMount --force --commit` stages/commits ONLY exact pushed paths (NEVER excluded/untracked secrets inside mount.from!)
      const up3 = path.join(root, "up3");
      const cons3 = path.join(root, "cons3");
      initGitRepo(up3);
      initGitRepo(cons3);
      fs.mkdirSync(path.join(up3, "packages/ui"), { recursive: true });
      fs.writeFileSync(path.join(up3, "packages/ui/Button.ts"), "export const b = 1;\n");
      git(["add", "."], up3);
      git(["commit", "-m", "c1"], up3);
      addMount(cons3, {
        name: "ui",
        repo: "acme/up3",
        local: "../up3",
        from: "packages/ui",
        to: "vendor/ui",
        exclude: ["**/*.local", "**/*.test.ts"],
      });
      fs.writeFileSync(path.join(up3, "packages/ui/secret.local"), "TOP_SECRET=123\n");
      fs.writeFileSync(path.join(up3, "packages/ui/wip.test.ts"), "test('wip', () => {});\n");
      fs.writeFileSync(path.join(cons3, "vendor/ui/Button.ts"), "export const b = 2;\n");

      const p3 = pushMount(cons3, "ui", { commitMessage: "fix btn", force: true });
      assert.equal(p3[0].committed, true);
      const committedFiles = git(["show", "--name-only", "--pretty=format:", "HEAD"], up3).split(/\r?\n/).filter(Boolean);
      assert.deepEqual(committedFiles, ["packages/ui/Button.ts"]);

      // P0-4: `removeMount(..., { deleteFiles: true })` never deletes a case-mismatched consumer-only file!
      if (process.platform === "darwin" || process.platform === "win32") {
        const up4 = path.join(root, "up4");
        const cons4 = path.join(root, "cons4");
        initGitRepo(up4);
        initGitRepo(cons4);
        fs.mkdirSync(path.join(up4, "src"), { recursive: true });
        fs.writeFileSync(path.join(up4, "src/Foo.ts"), "export const f = 1;\n");
        git(["add", "."], up4);
        git(["commit", "-m", "c1"], up4);
        addMount(cons4, { name: "ui", repo: "acme/up4", local: "../up4", from: "src", to: "vendor/ui" });

        fs.unlinkSync(path.join(cons4, "vendor/ui/Foo.ts"));
        fs.writeFileSync(path.join(cons4, "vendor/ui/foo.ts"), "export const mine = 'precious';\n");
        const rem = removeMount(cons4, "ui", { deleteFiles: true });
        assert.equal(rem.deletedFiles, 0);
        assert.equal(fs.existsSync(path.join(cons4, "vendor/ui/foo.ts")), true);
        assert.match(fs.readFileSync(path.join(cons4, "vendor/ui/foo.ts"), "utf8"), /precious/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R21-P1-5, P1-6, P1-7 & P1-8: removeEmptyParents after blocking file/dir swap, non-ASCII case-rename push, sparse fileCommits preserved on push, and binary case-rename conflict keeps disk & manifest aligned", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r21-p1-"));
    try {
      // P1-5: pullMount removes empty mismatched-case parent dir after unlinking blocking file/dir!
      if (process.platform === "darwin" || process.platform === "win32") {
        const up5 = path.join(root, "up5");
        const cons5 = path.join(root, "cons5");
        initGitRepo(up5);
        initGitRepo(cons5);
        fs.mkdirSync(path.join(up5, "src"), { recursive: true });
        fs.writeFileSync(path.join(up5, "src/keep.ts"), "export const k = 1;\n");
        git(["add", "."], up5);
        git(["commit", "-m", "c1"], up5);
        addMount(cons5, { name: "m", repo: "acme/up5", local: "../up5", from: "src", to: "vendor/m" });

        // Blocking file A/b -> upstream adds a/b/c.ts with --force
        fs.mkdirSync(path.join(cons5, "vendor/m/A"), { recursive: true });
        fs.writeFileSync(path.join(cons5, "vendor/m/A/b"), "blocker\n");
        fs.mkdirSync(path.join(up5, "src/a/b"), { recursive: true });
        fs.writeFileSync(path.join(up5, "src/a/b/c.ts"), "export const c = 1;\n");
        git(["add", "."], up5);
        git(["commit", "-m", "c2"], up5);
        const pull5a = pullMount(cons5, "m", { force: true })[0];
        assert.deepEqual(pull5a.conflicts, []);
        assert.ok(fs.readdirSync(path.join(cons5, "vendor/m")).includes("a"));
        assert.ok(fs.existsSync(path.join(cons5, "vendor/m/a/b/c.ts")));

        // Blocking empty dir X/y/ -> upstream adds file x/y (without --force)
        fs.mkdirSync(path.join(cons5, "vendor/m/X/y"), { recursive: true });
        fs.mkdirSync(path.join(up5, "src/x"), { recursive: true });
        fs.writeFileSync(path.join(up5, "src/x/y"), "file-y\n");
        git(["add", "."], up5);
        git(["commit", "-m", "c3"], up5);
        const pull5b = pullMount(cons5, "m")[0];
        assert.deepEqual(pull5b.conflicts, []);
        assert.ok(fs.readdirSync(path.join(cons5, "vendor/m")).includes("x"));
        assert.equal(fs.lstatSync(path.join(cons5, "vendor/m/x/y")).isFile(), true);
      }

      // P1-6: Non-ASCII filename case-only rename (`café.ts` -> `Café.ts`) commits cleanly (`core.quotepath=false`)!
      const up6 = path.join(root, "up6");
      const cons6 = path.join(root, "cons6");
      initGitRepo(up6);
      initGitRepo(cons6);
      fs.mkdirSync(path.join(up6, "packages/ui"), { recursive: true });
      fs.writeFileSync(path.join(up6, "packages/ui/café.ts"), "export const c = 1;\n");
      git(["add", "."], up6);
      git(["commit", "-m", "c1"], up6);
      addMount(cons6, { name: "ui", repo: "acme/up6", local: "../up6", from: "packages/ui", to: "vendor/ui" });

      fs.renameSync(path.join(cons6, "vendor/ui/café.ts"), path.join(cons6, "vendor/ui/_tmp.ts"));
      fs.renameSync(path.join(cons6, "vendor/ui/_tmp.ts"), path.join(cons6, "vendor/ui/Café.ts"));
      const p6 = pushMount(cons6, "ui", { commitMessage: "rename non-ascii" });
      assert.equal(p6[0].committed, true);
      assert.equal(git(["status", "--porcelain"], up6), "");

      // P1-7: Tracked-ref push preserves sparse `mount.fileCommits` for untouched `keptLocal` files!
      const up7 = path.join(root, "up7");
      const cons7 = path.join(root, "cons7");
      initGitRepo(up7);
      initGitRepo(cons7);
      fs.mkdirSync(path.join(up7, "src"), { recursive: true });
      fs.writeFileSync(path.join(up7, "src/a.ts"), "line1\nline2\nline3\nline4\nline5\n");
      fs.writeFileSync(path.join(up7, "src/b.ts"), "export const b = 1;\n");
      git(["add", "."], up7);
      git(["commit", "-m", "c1"], up7);
      addMount(cons7, { name: "m", repo: "acme/up7", local: "../up7", from: "src", to: "vendor/m" });
      const origA = fs.readFileSync(path.join(cons7, "vendor/m/a.ts"), "utf8");

      fs.writeFileSync(path.join(cons7, "vendor/m/a.ts"), "LOCAL1\nline2\nline3\nline4\nline5\n");
      fs.unlinkSync(path.join(up7, "src/a.ts"));
      git(["add", "-A"], up7);
      git(["commit", "-m", "c2 delete a"], up7);
      pullMount(cons7, "m");
      assert.ok(readManifest(cons7).mounts.m.fileCommits?.["a.ts"]);

      // Revert a.ts to c1, edit b.ts, and push b.ts -> fileCommits["a.ts"] MUST survive!
      fs.writeFileSync(path.join(cons7, "vendor/m/a.ts"), origA);
      fs.writeFileSync(path.join(cons7, "vendor/m/b.ts"), "export const b = 2;\n");
      pushMount(cons7, "m", { commitMessage: "fix b" });
      assert.ok(readManifest(cons7).mounts.m.fileCommits?.["a.ts"], "must keep sparse fileCommits['a.ts'] after pushing b.ts");

      // Now edit line1 of a.ts locally and re-add a.ts upstream editing line5 -> Pull MUST cleanly 3-way merge!
      fs.writeFileSync(path.join(cons7, "vendor/m/a.ts"), "LOCAL1\nline2\nline3\nline4\nline5\n");
      fs.writeFileSync(path.join(up7, "src/a.ts"), "line1\nline2\nline3\nline4\nUP5\n");
      git(["add", "-A"], up7);
      git(["commit", "-m", "c4 re-add a"], up7);
      const pull7 = pullMount(cons7, "m")[0];
      assert.deepEqual(pull7.conflicts, []);
      assert.deepEqual(pull7.merged, ["a.ts"]);
      const merged7 = fs.readFileSync(path.join(cons7, "vendor/m/a.ts"), "utf8");
      assert.match(merged7, /LOCAL1/);
      assert.match(merged7, /UP5/);

      // P1-8: Conflicted case-renamed binary file (`img.png` -> `Img.png`) keeps disk and graft.json aligned!
      const up8 = path.join(root, "up8");
      const cons8 = path.join(root, "cons8");
      initGitRepo(up8);
      initGitRepo(cons8);
      fs.mkdirSync(path.join(up8, "src"), { recursive: true });
      fs.writeFileSync(path.join(up8, "src/img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      git(["add", "."], up8);
      git(["commit", "-m", "c1"], up8);
      addMount(cons8, { name: "m", repo: "acme/up8", local: "../up8", from: "src", to: "vendor/m" });

      fs.writeFileSync(path.join(cons8, "vendor/m/img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xaa]));
      git(["mv", "src/img.png", "src/_i.png"], up8);
      git(["mv", "src/_i.png", "src/Img.png"], up8);
      fs.writeFileSync(path.join(up8, "src/Img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xbb]));
      git(["add", "-A"], up8);
      git(["commit", "-m", "c2"], up8);

      const pull8 = pullMount(cons8, "m")[0];
      assert.deepEqual(pull8.conflicts, ["Img.png"]);
      assert.ok(fs.readdirSync(path.join(cons8, "vendor/m")).includes("img.png"), "disk must keep img.png aligned with graft.json");
      assert.ok(Object.hasOwn(readManifest(cons8).mounts.m.files, "img.png"));
      const chk8 = checkMounts(cons8, { mountName: "m" })[0];
      assert.deepEqual(chk8.localAdded, []);
      assert.deepEqual(chk8.localMissing, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("R21-P1-5 & P1-9: watch removes empty mismatched parent dirs on blocking swap AND deletes files removed upstream before watch started", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-r21-watch-"));
    let handle = null;
    try {
      const up = path.join(root, "up");
      const app = path.join(root, "app");
      initGitRepo(up);
      initGitRepo(app);
      fs.mkdirSync(path.join(up, "src/A"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(up, "src/old.ts"), "export const old = 1;\n");
      fs.writeFileSync(path.join(up, "src/A/b"), "file-b\n");
      git(["add", "."], up);
      git(["commit", "-m", "c1"], up);
      addMount(app, { name: "m", repo: "acme/up", local: "../up", from: "src", to: "vendor/m" });

      // BEFORE watch starts: upstream deletes old.ts, swaps A/b -> a/b/c.ts, updates a.ts, commits c2!
      fs.unlinkSync(path.join(up, "src/old.ts"));
      fs.unlinkSync(path.join(up, "src/A/b"));
      fs.rmSync(path.join(up, "src/A"), { recursive: true, force: true });
      fs.mkdirSync(path.join(up, "src/a/b"), { recursive: true });
      fs.writeFileSync(path.join(up, "src/a/b/c.ts"), "export const c = 1;\n");
      fs.writeFileSync(path.join(up, "src/a.ts"), "export const a = 2;\n");
      git(["add", "-A"], up);
      git(["commit", "-m", "c2"], up);
      const c2 = git(["rev-parse", "HEAD"], up);

      handle = watchMounts(app, { mountName: "m", pollIntervalMs: 50, updateManifest: true });
      await new Promise((r) => setTimeout(r, 260));
      handle.close();
      handle = null;

      assert.equal(fs.existsSync(path.join(app, "vendor/m/old.ts")), false, "pre-watch upstream deletion must be synced");
      assert.ok(fs.existsSync(path.join(app, "vendor/m/a/b/c.ts")), "empty mismatched parent A/ must be pruned so a/b/c.ts syncs");
      assert.equal(readManifest(app).mounts.m.commit, c2);
      assert.equal(checkMounts(app, { mountName: "m" })[0].state, "in-sync");
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
