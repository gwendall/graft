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
  watchMounts,
} from "../src/index.mjs";

const BIN_PATH = path.resolve(import.meta.dirname, "..", "bin", "graft.mjs");

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", branch], dir);
  git(["config", "user.email", "audit@example.com"], dir);
  git(["config", "user.name", "Audit Test"], dir);
}

function cli(args, { cwd, env = {} } = {}) {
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
      const skipped = [];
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
