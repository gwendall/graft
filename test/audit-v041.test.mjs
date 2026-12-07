import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  addMount,
  checkMounts,
  doctorMounts,
  globToRegExp,
  hasConflictMarkers,
  matchesPatterns,
  pullMount,
  pushMount,
  readManifest,
  reconcileMounts,
  stampProvenanceHeader,
  stripProvenanceHeader,
  threeWayMerge,
  watchMounts,
} from "../src/index.mjs";

const BIN = path.resolve(import.meta.dirname, "../bin/graft.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")).version;

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir, { bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) {
    git(["init", "--bare", "-b", "main"], dir);
    return;
  }
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Audit Test"], dir);
  git(["config", "user.email", "audit@graft.local"], dir);
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe("audit hardening regressions (security, reconcile, forked, globs, provenance, watch)", () => {
  it("P0 security: blocks direct local filesystem paths in committed mount.repo unless GRAFT_ALLOW_MANIFEST_LOCAL=1, and keeps addMount portable", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-sec-repo-"));
    const secretDir = path.join(root, "outside-secret");
    const upstream = path.join(root, "upstream");
    const consumer = path.join(root, "consumer");
    try {
      writeFile(path.join(secretDir, "id_rsa"), "PRIVATE_KEY_DATA\n");
      initGitRepo(upstream);
      writeFile(path.join(upstream, "src/ok.ts"), "export const ok = 1;\n");
      git(["add", "-A"], upstream);
      git(["commit", "-m", "init"], upstream);

      initGitRepo(consumer);
      // 1. addMount with local path in `repo` stores it privately in .graft.local.json & writes portable slug in graft.json
      addMount(consumer, { name: "ui", repo: upstream, from: "src", to: "vendor/ui" });
      const manifest = readManifest(consumer);
      assert.equal(manifest.mounts.ui.repo, "upstream");
      assert.equal(manifest.mounts.ui.local, undefined);
      assert.ok(fs.existsSync(path.join(consumer, ".graft.local.json")));

      // 2. Malicious PR tampering graft.json with direct local path in `repo` (without local link) is blocked!
      fs.unlinkSync(path.join(consumer, ".graft.local.json"));
      const manifestPath = path.join(consumer, "graft.json");
      const tampered = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      tampered.mounts.ui.repo = secretDir;
      tampered.mounts.ui.from = ".";
      fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));

      assert.throws(() => pullMount(consumer, "ui"), /Unsafe manifest "repo" local path/);
      assert.throws(() => checkMounts(consumer), /Unsafe manifest "repo" local path/);
      assert.throws(() => pushMount(consumer, "ui"), /Unsafe manifest "repo" local path/);

      // Relative traversal path, bare ".", "..", and Windows relative/UNC paths in `repo` are also blocked!
      for (const badRepo of ["../outside-secret", "..", ".", ".\\outside-secret", "..\\outside-secret", "\\\\server\\share"]) {
        tampered.mounts.ui.repo = badRepo;
        fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));
        assert.throws(() => pullMount(consumer, "ui"), /Unsafe manifest "repo" local path/, `expected block for ${badRepo}`);
      }
      tampered.mounts.ui.repo = "../outside-secret";
      fs.writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));

      // Doctor reports error (and warns about machine-specific repo path)
      const doc = doctorMounts(consumer);
      assert.equal(doc.ok, false);
      assert.ok(doc.warnings.some((w) => w.includes('local path in "repo"')));

      // Explicit GRAFT_ALLOW_MANIFEST_LOCAL=1 opt-in works when trusted
      process.env.GRAFT_ALLOW_MANIFEST_LOCAL = "1";
      try {
        const res = checkMounts(consumer);
        assert.equal(res[0].resolvedVia, "repo-path");
      } finally {
        delete process.env.GRAFT_ALLOW_MANIFEST_LOCAL;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P0 reconcile: never bypasses --verify or pushes mount A when mount B has conflicts or errors", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-rec-gate-"));
    const bareA = path.join(root, "originA.git");
    const upA = path.join(root, "upA");
    const bareB = path.join(root, "originB.git");
    const upB = path.join(root, "upB");
    const consumer = path.join(root, "consumer");
    try {
      initGitRepo(bareA, { bare: true });
      initGitRepo(upA);
      git(["remote", "add", "origin", bareA], upA);
      writeFile(path.join(upA, "pkg/a.ts"), "export const A = 1;\n");
      git(["add", "-A"], upA);
      git(["commit", "-m", "init A"], upA);
      git(["push", "-u", "origin", "main"], upA);

      initGitRepo(bareB, { bare: true });
      initGitRepo(upB);
      git(["remote", "add", "origin", bareB], upB);
      writeFile(path.join(upB, "pkg/b.ts"), "export const B = 1;\n");
      git(["add", "-A"], upB);
      git(["commit", "-m", "init B"], upB);
      git(["push", "-u", "origin", "main"], upB);

      initGitRepo(consumer);
      addMount(consumer, { name: "a", repo: pathToFileURL(bareA).href, from: "pkg", to: "vendor/a" });
      addMount(consumer, { name: "b", repo: pathToFileURL(bareB).href, from: "pkg", to: "vendor/b" });

      // Edit mount A cleanly (eligible for push) while mount B has unresolved conflict markers
      const fileA = path.join(consumer, "vendor/a/a.ts");
      writeFile(fileA, fs.readFileSync(fileA, "utf8").replace("A = 1", "A = 99"));
      writeFile(
        path.join(consumer, "vendor/b/b.ts"),
        "<<<<<<< local\nexport const B = 2;\n=======\nexport const B = 3;\n>>>>>>> upstream\n",
      );

      const res = reconcileMounts(consumer, {
        remote: true,
        verify: 'node -e "process.exit(0)"',
      });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 2);
      assert.equal(res.hasConflicts, true);
      assert.equal(res.pushedUpstream, false);
      assert.equal(res.verification, null);
      const mA = res.mounts.find((m) => m.name === "a");
      assert.equal(mA.action, "skipped");
      assert.match(mA.reason || "", /conflict/i);
      // Confirm nothing was pushed to bareA!
      assert.throws(() => git(["rev-parse", "refs/heads/graft/reconcile/a"], bareA));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P1 forked: reconcile flags modify/delete conflict when upstream deletes a locally forked file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-fork-del-"));
    const bare = path.join(root, "origin.git");
    const up = path.join(root, "up");
    const consumer = path.join(root, "consumer");
    try {
      initGitRepo(bare, { bare: true });
      initGitRepo(up);
      git(["remote", "add", "origin", bare], up);
      writeFile(path.join(up, "kit/alpha.ts"), "export const A = 1;\n");
      writeFile(path.join(up, "kit/theme.ts"), 'export const COLOR = "blue";\n');
      git(["add", "-A"], up);
      git(["commit", "-m", "init"], up);
      git(["push", "-u", "origin", "main"], up);

      initGitRepo(consumer);
      addMount(consumer, {
        name: "kit",
        repo: pathToFileURL(bare).href,
        from: "kit",
        to: "vendor/kit",
        forked: ["theme.ts"],
      });

      // Consumer intentionally customizes forked theme.ts
      const themePath = path.join(consumer, "vendor/kit/theme.ts");
      writeFile(themePath, fs.readFileSync(themePath, "utf8").replace("blue", "brand-red"));
      assert.equal(checkMounts(consumer)[0].state, "in-sync");

      // Upstream deletes theme.ts
      fs.unlinkSync(path.join(up, "kit/theme.ts"));
      git(["add", "-A"], up);
      git(["commit", "-m", "delete theme"], up);
      git(["push", "origin", "main"], up);

      const res = reconcileMounts(consumer, { remote: true });
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 2);
      assert.equal(res.hasConflicts, true);
      assert.equal(res.mounts[0].action, "conflict");
      assert.ok(res.mounts[0].conflicts.includes("theme.ts"));
      // Local forked file is preserved on disk
      assert.match(fs.readFileSync(themePath, "utf8"), /brand-red/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P1 forked + watch: protects forked files even with --force and does not block --update-manifest (preserving base fileCommits)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-watch-fork-"));
    const up = path.join(root, "up");
    const consumer = path.join(root, "consumer");
    let handle = null;
    try {
      initGitRepo(up);
      writeFile(path.join(up, "kit/alpha.ts"), "export const A = 1;\n");
      writeFile(
        path.join(up, "kit/theme.ts"),
        ['export const BRAND = "default";', "export const SPACE = 4;", "export const FONT = 'Inter';", "export const R = 8;"].join("\n") + "\n",
      );
      git(["add", "-A"], up);
      git(["commit", "-m", "v1"], up);
      const c1 = git(["rev-parse", "HEAD"], up);

      initGitRepo(consumer);
      addMount(consumer, {
        name: "kit",
        repo: "acme/up",
        local: "../up",
        from: "kit",
        to: "vendor/kit",
        forked: ["theme.ts"],
      });

      const localTheme = path.join(consumer, "vendor/kit/theme.ts");
      writeFile(localTheme, fs.readFileSync(localTheme, "utf8").replace("default", "my-brand"));

      handle = watchMounts(consumer, {
        mountName: "kit",
        force: true,
        updateManifest: true,
        pollIntervalMs: 80,
      });

      // Upstream edits both alpha.ts and theme.ts (disjoint line) and commits
      writeFile(path.join(up, "kit/alpha.ts"), "export const A = 2;\n");
      writeFile(
        path.join(up, "kit/theme.ts"),
        ['export const BRAND = "default";', "export const SPACE = 4;", "export const FONT = 'Inter';", "export const R = 16;"].join("\n") + "\n",
      );
      git(["add", "-A"], up);
      git(["commit", "-m", "v2"], up);
      const c2 = git(["rev-parse", "HEAD"], up);

      // Wait for watch to sync alpha.ts and update manifest
      for (let i = 0; i < 30; i++) {
        if (readManifest(consumer).mounts.kit.commit === c2) break;
        await wait(100);
      }

      handle.close();
      handle = null;

      // Forked theme.ts was NOT clobbered despite force: true
      assert.match(fs.readFileSync(localTheme, "utf8"), /my-brand/);
      // alpha.ts synced and manifest advanced to c2 while recording c1 as base commit for theme.ts!
      assert.match(fs.readFileSync(path.join(consumer, "vendor/kit/alpha.ts"), "utf8"), /A = 2/);
      const m = readManifest(consumer).mounts.kit;
      assert.equal(m.commit, c2);
      assert.equal(m.fileCommits?.["theme.ts"], c1);

      // Subsequent pullMount cleanly 3-way merges theme.ts using preserved c1 ancestor!
      const [pulled] = pullMount(consumer, "kit");
      assert.deepEqual(pulled.conflicts, []);
      assert.deepEqual(pulled.merged, ["theme.ts"]);
      const mergedTheme = fs.readFileSync(localTheme, "utf8");
      assert.match(mergedTheme, /my-brand/);
      assert.match(mergedTheme, /R = 16/);
    } finally {
      if (handle) handle.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P2: supports {a,b} globs, Go //go:build prologues, Markdown code-fence conflict guard, CRLF 3-way merge, and dynamic CLI version", () => {
    // 1. Brace expansion {a,b} + literal {id}
    assert.equal(globToRegExp("**/*.{test,spec}.{ts,tsx}").test("src/ui/Button.test.tsx"), true);
    assert.equal(globToRegExp("**/*.{test,spec}.{ts,tsx}").test("a.spec.ts"), true);
    assert.equal(globToRegExp("**/*.{test,spec}.{ts,tsx}").test("src/ui/Button.tsx"), false);
    assert.equal(globToRegExp("routes/{id}.ts").test("routes/{id}.ts"), true);
    assert.equal(matchesPatterns("src/foo.spec.ts", undefined, ["**/*.{test,spec}.*"]), false);
    assert.equal(matchesPatterns("src/foo.ts", undefined, ["**/*.{test,spec}.*"]), true);

    // 2. Go build tags preserved above @graft-source
    const meta = { repo: "acme/go-kit", sourceRelPath: "pkg/net.go", commit: "abcdef123456" };
    const goSrc = "//go:build linux\n// +build linux\n\npackage net\n";
    const stampedGo = stampProvenanceHeader(goSrc, "net.go", meta);
    assert.ok(stampedGo.startsWith("//go:build linux\n// +build linux\n// @graft-source "));
    assert.equal(stripProvenanceHeader(stampedGo, "net.go"), goSrc);

    // 3. Markdown fenced code blocks don't cause false-positive conflict markers; real conflicts & ordering do
    const mdDoc = Buffer.from(
      "# Conflicts\n\n```text\n<<<<<<< local\na\n=======\nb\n>>>>>>> upstream\n```\n",
      "utf8",
    );
    assert.equal(hasConflictMarkers(mdDoc, "README.md"), false);
    const mdRealConflict = Buffer.from("# Title\n<<<<<<< local\na\n=======\nb\n>>>>>>> upstream\n", "utf8");
    assert.equal(hasConflictMarkers(mdRealConflict, "README.md"), true);
    const reversedMarkers = Buffer.from(">>>>>>> upstream\n=======\n<<<<<<< local\n", "utf8");
    assert.equal(hasConflictMarkers(reversedMarkers, "a.ts"), false);

    // 4. threeWayMerge preserves CRLF line endings
    const base = "line1\r\nline2\r\nline3\r\nline4\r\n";
    const ours = "line1-local\r\nline2\r\nline3\r\nline4\r\n";
    const theirs = "line1\r\nline2\r\nline3\r\nline4-up\r\n";
    const merged = threeWayMerge(base, ours, theirs);
    assert.equal(merged.conflict, false);
    assert.equal(merged.content, "line1-local\r\nline2\r\nline3\r\nline4-up\r\n");

    // 5. CLI --version matches package.json dynamically
    const out = execFileSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).trim();
    assert.equal(out, PKG_VERSION);
  });
});
