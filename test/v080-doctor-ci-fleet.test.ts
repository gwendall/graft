import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  addMount,
  auditWorkflows,
  doctorMounts,
  fixDoctorIssues,
  initCiWorkflow,
  linkRepo,
  scanFleetDoctor,
} from "../src/index.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function findRepoRoot(): string {
  let dir = import.meta.dirname;
  while (!fs.existsSync(path.join(dir, "action.yml")) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  return dir;
}

describe("v0.8.0 doctor workflow audit, --fix, init ci, fleet scan & floating major tag", () => {
  it("auditWorkflows detects outdated graft actions, deprecated Node 20 actions, fragile force-with-lease, and gh pr edit", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v080-audit-"));
    try {
      writeFile(
        path.join(root, ".github/workflows/graft-reconcile.yml"),
        `name: Graft Reconcile
on:
  schedule:
    - cron: "0 */6 * * *"
jobs:
  reconcile:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - uses: pnpm/action-setup@v4
      - uses: gwendall/graft@v0.5.0
        with:
          token: \${{ secrets.GRAFT_SYNC_TOKEN }}
          auto-merge: true
          branch: chore/graft-sync
`,
      );
      writeFile(
        path.join(root, ".github/workflows/sync-legacy.yml"),
        `name: Sync Legacy
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          node scripts/sync-modelpod.mjs
          git push --force-with-lease origin chore/sync
          gh pr edit 12 --body "updated"
`,
      );
      // Unrelated workflow should NOT be touched or flagged
      writeFile(
        path.join(root, ".github/workflows/deploy.yml"),
        `name: Deploy
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
      );

      const audit = auditWorkflows(root, { currentVersion: "0.8.0" });
      assert.equal(audit.scannedFiles, 3);
      assert.deepEqual(audit.graftWorkflowFiles, [
        ".github/workflows/graft-reconcile.yml",
        ".github/workflows/sync-legacy.yml",
      ]);
      assert.equal(audit.usesAutoMerge, true);
      assert.deepEqual(audit.referencedSecrets, ["GRAFT_SYNC_TOKEN"]);
      assert.deepEqual(audit.prBranches, ["chore/graft-sync"]);

      const codes = audit.findings.map((f) => f.code);
      assert.ok(codes.includes("outdated-graft-action"), `expected outdated-graft-action in ${codes}`);
      assert.ok(codes.includes("deprecated-node20-action"), `expected deprecated-node20-action in ${codes}`);
      assert.ok(codes.includes("fragile-force-with-lease"), `expected fragile-force-with-lease in ${codes}`);
      assert.ok(codes.includes("graphql-pr-edit"), `expected graphql-pr-edit in ${codes}`);
      assert.ok(codes.includes("custom-sync-script"), `expected custom-sync-script in ${codes}`);
      assert.ok(
        audit.findings.every((f) => f.file !== ".github/workflows/deploy.yml"),
        "unrelated workflows must not be flagged",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fixDoctorIssues upgrades tag-pinned graft & Node 20 actions, cleans dead links, and preserves SHA-pinned refs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v080-fix-"));
    const prevLinks = process.env.GRAFT_LINKS_FILE;
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_LINKS_FILE = path.join(root, "links.json");
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    try {
      const repoDir = path.join(root, "app");
      const deadDir = path.join(root, "vanished-upstream");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(deadDir, { recursive: true });
      writeFile(path.join(repoDir, "graft.json"), JSON.stringify({ version: 1, mounts: {} }, null, 2));

      linkRepo("acme/dead-repo", deadDir, { cwd: repoDir });
      linkRepo("dead-mount", deadDir, { cwd: repoDir, projectLocal: true });
      fs.rmSync(deadDir, { recursive: true, force: true });

      const wfPath = path.join(repoDir, ".github/workflows/graft-reconcile.yml");
      writeFile(
        wfPath,
        `name: Graft Reconcile
jobs:
  reconcile:
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - uses: pnpm/action-setup@v4
      - uses: gwendall/graft@v0.6.1
`,
      );
      const pinnedPath = path.join(repoDir, ".github/workflows/graft-pinned.yml");
      writeFile(
        pinnedPath,
        `name: Graft Pinned
jobs:
  reconcile:
    steps:
      - uses: gwendall/graft@176cc88030e417de0714ada8deaaa92c766bc8f3 # v0.7.1
`,
      );

      // Dry-run does not mutate disk
      const dry = fixDoctorIssues(repoDir, { pinMajor: true, dryRun: true, currentVersion: "0.8.0" });
      assert.equal(dry.ok, true);
      assert.equal(dry.dryRun, true);
      assert.ok(dry.actions.length >= 6);
      assert.ok(fs.readFileSync(wfPath, "utf8").includes("gwendall/graft@v0.6.1"));

      // Real run applies all safe fixes
      const res = fixDoctorIssues(repoDir, { pinMajor: true, currentVersion: "0.8.0" });
      assert.equal(res.ok, true);
      assert.ok(res.actions.some((a) => a.kind === "remove-dead-machine-link" && a.applied));
      assert.ok(res.actions.some((a) => a.kind === "remove-dead-project-link" && a.applied));
      assert.ok(res.actions.some((a) => a.kind === "upgrade-graft-action" && a.applied));
      assert.ok(res.actions.some((a) => a.kind === "upgrade-node24-action" && a.applied));

      const updatedWf = fs.readFileSync(wfPath, "utf8");
      assert.ok(updatedWf.includes("actions/checkout@v5"));
      assert.ok(updatedWf.includes("actions/setup-node@v5"));
      assert.ok(updatedWf.includes("pnpm/action-setup@v5"));
      assert.ok(updatedWf.includes("gwendall/graft@v0"));

      // SHA-pinned workflow must stay intact
      assert.ok(
        fs.readFileSync(pinnedPath, "utf8").includes("gwendall/graft@176cc88030e417de0714ada8deaaa92c766bc8f3 # v0.7.1"),
      );

      // Idempotent second run finds nothing to fix
      const second = fixDoctorIssues(repoDir, { pinMajor: true, currentVersion: "0.8.0" });
      assert.equal(second.actions.length, 0);
    } finally {
      if (prevLinks === undefined) delete process.env.GRAFT_LINKS_FILE;
      else process.env.GRAFT_LINKS_FILE = prevLinks;
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("initCiWorkflow auto-detects pnpm/scripts/mounts and generates valid reconcile & fanout workflows", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v080-init-ci-"));
    try {
      writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ name: "my-app", scripts: { typecheck: "tsc --noEmit", test: "vitest run" } }),
      );
      writeFile(
        path.join(root, "graft.json"),
        JSON.stringify({
          version: 1,
          mounts: {
            ui: { repo: "acme/kit", from: "ui", to: "packages/vendor/ui", ref: "main", header: true, files: {} },
          },
        }),
      );

      const rec = initCiWorkflow(root, { autoMerge: true });
      assert.equal(rec.written, true);
      assert.equal(rec.path, ".github/workflows/graft-reconcile.yml");
      assert.equal(rec.detectedPackageManager, "pnpm");
      assert.equal(rec.detectedInstall, "pnpm install --frozen-lockfile");
      assert.equal(rec.detectedVerify, "pnpm typecheck && pnpm test");
      assert.equal(rec.actionRef, "gwendall/graft@v0");
      assert.ok(rec.content.includes("uses: actions/checkout@v5"));
      assert.ok(rec.content.includes("uses: pnpm/action-setup@v5"));
      assert.ok(rec.content.includes('      - "packages/vendor/ui/**"'));
      assert.ok(rec.content.includes("auto-merge: true"));

      // Refuses to overwrite without --force
      assert.throws(() => initCiWorkflow(root), /already exists/);

      // Generated workflow passes auditWorkflows with zero findings!
      const audit = auditWorkflows(root, { currentVersion: "0.8.0" });
      assert.equal(audit.findings.length, 0, `expected 0 findings on generated workflow, got: ${JSON.stringify(audit.findings)}`);

      // Fan-out workflow generation
      const fan = initCiWorkflow(root, { type: "fanout" });
      assert.equal(fan.written, true);
      assert.equal(fan.path, ".github/workflows/graft-fanout.yml");
      assert.equal(fan.actionRef, "gwendall/graft/fanout@v0");
      assert.ok(fan.content.includes("uses: gwendall/graft/fanout@v0"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scanFleetDoctor scans multiple repos under a workspace root in one shared session", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v080-fleet-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevLinks = process.env.GRAFT_LINKS_FILE;
    const prevAllowFile = process.env.GRAFT_ALLOW_FILE_REMOTE;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    process.env.GRAFT_LINKS_FILE = path.join(root, "links.json");
    process.env.GRAFT_ALLOW_FILE_REMOTE = "1";
    try {
      const bare = path.join(root, "upstream.git");
      const seed = path.join(root, "seed");
      const appA = path.join(root, "workspace/app-a");
      const appB = path.join(root, "workspace/app-b");
      fs.mkdirSync(bare, { recursive: true });
      fs.mkdirSync(seed, { recursive: true });
      fs.mkdirSync(appA, { recursive: true });
      fs.mkdirSync(appB, { recursive: true });

      git(["init", "--bare", "-b", "main"], bare);
      git(["init", "-b", "main"], seed);
      git(["config", "user.email", "t@t.dev"], seed);
      git(["config", "user.name", "Test"], seed);
      writeFile(path.join(seed, "shared/a.ts"), "export const A = 1;\n");
      git(["add", "."], seed);
      git(["commit", "-m", "init"], seed);
      git(["remote", "add", "origin", bare], seed);
      git(["push", "-u", "origin", "main"], seed);

      const repoUrl = pathToFileURL(bare).href;
      addMount(appA, { name: "shared", repo: repoUrl, from: "shared", to: "vendor/shared", ref: "main" });
      addMount(appB, { name: "shared", repo: repoUrl, from: "shared", to: "vendor/shared", ref: "main" });
      writeFile(
        path.join(appB, ".github/workflows/graft-reconcile.yml"),
        "name: Graft\njobs:\n  r:\n    steps:\n      - uses: gwendall/graft@v0.5.0\n",
      );

      const fleet = scanFleetDoctor(path.join(root, "workspace"));
      assert.equal(fleet.ok, true);
      assert.equal(fleet.totals.repos, 2);
      assert.equal(fleet.totals.healthyRepos, 2);
      assert.equal(fleet.totals.mounts, 2);
      assert.equal(fleet.totals.workflowFindings, 1);

      const repB = doctorMounts(appB);
      assert.equal(repB.workflows?.findings.length, 1);
      assert.equal(repB.workflows?.findings[0].code, "outdated-graft-action");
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

  it("release.yml maintains floating major tag (v0/v1) and action.yml auto-closes obsolete sync PRs when in-sync", () => {
    const repoRoot = findRepoRoot();
    const releaseYml = fs.readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
    assert.ok(releaseYml.includes('"v*.*.*"'), "release.yml must trigger only on semver v*.*.* tags to avoid re-trigger loops on v0");
    assert.ok(releaseYml.includes('git push -f origin "refs/tags/${MAJOR}"'), "release.yml must update floating major tag");

    const actionYml = fs.readFileSync(path.join(repoRoot, "action.yml"), "utf8");
    assert.ok(
      actionYml.includes("Closed obsolete sync PR"),
      "action.yml precheck must auto-close obsolete sync PRs when base branch is already in-sync",
    );
  });

  it("CLI binary accepts doctor --scan, doctor --fix --pin-major --dry-run, and init ci --dry-run flags", () => {
    const repoRoot = findRepoRoot();
    const binPath = path.join(repoRoot, "dist/bin/graft.js");
    if (!fs.existsSync(binPath)) return;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v080-cli-"));
    try {
      const app = path.join(root, "app");
      writeFile(path.join(app, "graft.json"), JSON.stringify({ version: 1, mounts: {} }, null, 2));
      writeFile(
        path.join(app, ".github/workflows/graft-reconcile.yml"),
        "name: Graft\njobs:\n  r:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: gwendall/graft@v0.5.0\n",
      );

      const scanJson = JSON.parse(
        execFileSync(process.execPath, [binPath, "doctor", "--scan", root, "--max-depth", "1", "--json"], {
          encoding: "utf8",
        }),
      );
      assert.equal(scanJson.totals.repos, 1);
      assert.equal(scanJson.totals.workflowFindings, 2);

      const fixJson = JSON.parse(
        execFileSync(
          process.execPath,
          [binPath, "doctor", "--fix", "--pin-major", "--dry-run", "--cwd", app, "--json"],
          { encoding: "utf8" },
        ),
      );
      assert.equal(fixJson.ok, true);
      assert.equal(fixJson.dryRun, true);
      assert.ok(fixJson.actions.length >= 2);

      const initJson = JSON.parse(
        execFileSync(
          process.execPath,
          [binPath, "init", "ci", "--type", "fanout", "--dry-run", "--cwd", app, "--json"],
          { encoding: "utf8" },
        ),
      );
      assert.equal(initJson.type, "fanout");
      assert.equal(initJson.actionRef, "gwendall/graft/fanout@v0");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
