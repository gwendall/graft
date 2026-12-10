import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  addMount,
  checkMounts,
  pullMount,
  pushMount,
  readManifest,
  stampProvenanceHeader,
  stripProvenanceHeader,
  watchMounts,
  type WatchEvent,
} from "../src/index.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-test-"));
  const master = path.join(root, "master-repo");
  const consumer = path.join(root, "consumer-repo");
  fs.mkdirSync(path.join(master, "packages/ui/src"), { recursive: true });
  fs.mkdirSync(consumer, { recursive: true });

  git(["init", "-b", "main"], master);
  git(["config", "user.email", "test@example.com"], master);
  git(["config", "user.name", "Graft Test"], master);

  fs.writeFileSync(
    path.join(master, "packages/ui/src/hello.ts"),
    'export function greet(name: string) {\n  return `Hello ${name}`;\n}\n',
  );
  fs.writeFileSync(
    path.join(master, "packages/ui/src/tokens.json"),
    '{"accent":"#10b981"}\n',
  );
  fs.writeFileSync(
    path.join(master, "packages/ui/src/hello.test.ts"),
    "// excluded test file\n",
  );

  git(["add", "."], master);
  git(["commit", "-m", "initial master"], master);

  git(["init", "-b", "main"], consumer);
  git(["config", "user.email", "test@example.com"], consumer);
  git(["config", "user.name", "Graft Test"], consumer);

  return { root, master, consumer, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe("graft provenance headers", () => {
  it("stamps and strips TS, Python, Markdown, and skips JSON cleanly", () => {
    const meta = { repo: "acme/core", sourceRelPath: "src/a.ts", commit: "abcdef123456" };
    const ts = "export const x = 1;\n";
    const stampedTs = stampProvenanceHeader(ts, "a.ts", meta);
    assert.ok(stampedTs.startsWith("// @graft-source acme/core:src/a.ts@abcdef1234"));
    assert.equal(stripProvenanceHeader(stampedTs, "a.ts"), ts);

    const py = "#!/usr/bin/env python3\nprint('hi')\n";
    const stampedPy = stampProvenanceHeader(py, "run.py", meta);
    assert.ok(stampedPy.startsWith("#!/usr/bin/env python3\n# @graft-source "));
    assert.equal(stripProvenanceHeader(stampedPy, "run.py"), py);

    const md = "# Title\n";
    const stampedMd = stampProvenanceHeader(md, "doc.md", meta);
    assert.ok(stampedMd.startsWith("<!-- @graft-source "));
    assert.equal(stripProvenanceHeader(stampedMd, "doc.md"), md);

    const json = '{"ok":true}\n';
    assert.equal(stampProvenanceHeader(json, "data.json", meta), json);
  });
});

describe("graft end-to-end sync engine", () => {
  it("adds a mount, stamps provenance, excludes tests, and reports in-sync", () => {
    const { master, consumer, cleanup } = makeTempWorkspace();
    try {
      const res = addMount(consumer, {
        name: "ui",
        repo: "acme/master-repo",
        local: "../master-repo",
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      assert.equal(res[0].updated.length, 2);
      assert.ok(fs.existsSync(path.join(consumer, "src/vendor/ui/hello.ts")));
      assert.ok(fs.existsSync(path.join(consumer, "src/vendor/ui/tokens.json")));
      assert.ok(!fs.existsSync(path.join(consumer, "src/vendor/ui/hello.test.ts")));

      const tsContent = fs.readFileSync(path.join(consumer, "src/vendor/ui/hello.ts"), "utf8");
      assert.ok(tsContent.includes("@graft-source acme/master-repo:packages/ui/src/hello.ts@"));

      // JSON remains valid JSON with no header comment
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(consumer, "src/vendor/ui/tokens.json"), "utf8")),
        { accent: "#10b981" },
      );

      const report = checkMounts(consumer);
      assert.equal(report[0].state, "in-sync");
      assert.equal(Object.keys(readManifest(consumer).mounts.ui.files).length, 2);
    } finally {
      cleanup();
    }
  });

  it("performs clean 3-way merge when upstream and local edit different lines", () => {
    const { master, consumer, cleanup } = makeTempWorkspace();
    try {
      fs.writeFileSync(
        path.join(master, "packages/ui/src/shared.ts"),
        "export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\n",
      );
      git(["add", "."], master);
      git(["commit", "-m", "add shared.ts"], master);

      addMount(consumer, {
        name: "ui",
        repo: "acme/master-repo",
        local: "../master-repo",
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      // Local edit on line 1 (A = 10)
      const localFile = path.join(consumer, "src/vendor/ui/shared.ts");
      fs.writeFileSync(localFile, fs.readFileSync(localFile, "utf8").replace("A = 1", "A = 10"));

      // Upstream edit on line 4 (D = 40)
      const upFile = path.join(master, "packages/ui/src/shared.ts");
      fs.writeFileSync(upFile, fs.readFileSync(upFile, "utf8").replace("D = 4", "D = 40"));
      git(["add", "."], master);
      git(["commit", "-m", "update D"], master);

      assert.equal(checkMounts(consumer)[0].state, "diverged");

      const pulled = pullMount(consumer, "ui");
      assert.deepEqual(pulled[0].merged, ["shared.ts"]);
      assert.deepEqual(pulled[0].conflicts, []);

      const finalText = stripProvenanceHeader(fs.readFileSync(localFile, "utf8"), "shared.ts");
      assert.ok(finalText.includes("A = 10"));
      assert.ok(finalText.includes("D = 40"));
    } finally {
      cleanup();
    }
  });

  it("preserves conflict markers when upstream and local edit the exact same line", () => {
    const { master, consumer, cleanup } = makeTempWorkspace();
    try {
      addMount(consumer, {
        name: "ui",
        repo: "acme/master-repo",
        local: "../master-repo",
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      const localFile = path.join(consumer, "src/vendor/ui/hello.ts");
      fs.writeFileSync(localFile, fs.readFileSync(localFile, "utf8").replace("Hello", "Bonjour"));

      const upFile = path.join(master, "packages/ui/src/hello.ts");
      fs.writeFileSync(upFile, fs.readFileSync(upFile, "utf8").replace("Hello", "Hola"));
      git(["add", "."], master);
      git(["commit", "-m", "hola"], master);

      const pulled = pullMount(consumer, "ui");
      assert.deepEqual(pulled[0].conflicts, ["hello.ts"]);
      const content = fs.readFileSync(localFile, "utf8");
      assert.ok(content.includes("<<<<<<<"));
      assert.ok(content.includes("Bonjour"));
      assert.ok(content.includes("Hola"));
    } finally {
      cleanup();
    }
  });

  it("pushes local fixes upstream cleanly with provenance headers stripped", () => {
    const { master, consumer, cleanup } = makeTempWorkspace();
    try {
      addMount(consumer, {
        name: "ui",
        repo: "acme/master-repo",
        local: "../master-repo",
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      const localFile = path.join(consumer, "src/vendor/ui/hello.ts");
      fs.writeFileSync(localFile, fs.readFileSync(localFile, "utf8").replace("Hello", "Salut"));

      assert.equal(checkMounts(consumer)[0].state, "local-edits");

      const pushed = pushMount(consumer, "ui", {
        branch: "graft/fix-greet",
        commitMessage: "fix(ui): use Salut greeting",
      });

      assert.deepEqual(pushed[0].pushed, ["hello.ts"]);
      assert.equal(pushed[0].branch, "graft/fix-greet");
      assert.equal(pushed[0].isolatedWorktree, true);
      // Master's live checkout stays safely on `main` (never hijacked by worktree push!)
      assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], master), "main");

      // The PR branch in master has the clean header-stripped commit
      const branchContent = git(["show", "graft/fix-greet:packages/ui/src/hello.ts"], master);
      assert.ok(branchContent.includes("Salut"));
      assert.ok(!branchContent.includes("@graft-source"));

      // Pulling before PR merge must NOT clobber the local fix!
      const preMergePull = pullMount(consumer, "ui");
      assert.deepEqual(preMergePull[0].keptLocal, ["hello.ts"]);
      assert.ok(fs.readFileSync(localFile, "utf8").includes("Salut"));

      // Once PR branch is merged into master/main, consumer fast-forwards cleanly to in-sync
      git(["merge", "--ff-only", "graft/fix-greet"], master);
      pullMount(consumer, "ui");
      assert.equal(checkMounts(consumer)[0].state, "in-sync");
    } finally {
      cleanup();
    }
  });

  it("mirrors upstream edits live with watchMounts while protecting dirty local files", async () => {
    const { master, consumer, cleanup } = makeTempWorkspace();
    let handle = null;
    try {
      addMount(consumer, {
        name: "ui",
        repo: "acme/master-repo",
        local: "../master-repo",
        from: "packages/ui/src",
        to: "src/vendor/ui",
        exclude: ["**/*.test.*"],
      });

      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, {
        mountName: "ui",
        onEvent: (ev) => events.push(ev),
      });

      // Give fs.watch a tick to arm
      await new Promise((r) => setTimeout(r, 100));

      // Edit upstream file -> should mirror into consumer cleanly
      fs.writeFileSync(
        path.join(master, "packages/ui/src/hello.ts"),
        'export function greet(name: string) {\n  return `Hey ${name}!`;\n}\n',
      );
      await new Promise((r) => setTimeout(r, 300));

      const synced = fs.readFileSync(path.join(consumer, "src/vendor/ui/hello.ts"), "utf8");
      assert.ok(synced.includes("Hey ${name}!"));
      assert.ok(synced.includes("@graft-source"));
      assert.ok(events.some((e) => e.type === "synced" && e.file === "hello.ts"));

      // Dirty local file -> subsequent upstream edit must be skipped, not clobbered
      fs.writeFileSync(
        path.join(consumer, "src/vendor/ui/hello.ts"),
        synced.replace("Hey", "LocalEdit"),
      );
      fs.writeFileSync(
        path.join(master, "packages/ui/src/hello.ts"),
        'export function greet(name: string) {\n  return `OverwriteAttempt ${name}`;\n}\n',
      );
      await new Promise((r) => setTimeout(r, 300));

      const after = fs.readFileSync(path.join(consumer, "src/vendor/ui/hello.ts"), "utf8");
      assert.ok(after.includes("LocalEdit"));
      assert.ok(!after.includes("OverwriteAttempt"));
      assert.ok(events.some((e) => e.type === "skipped-dirty" && e.file === "hello.ts"));
    } finally {
      handle?.close();
      cleanup();
    }
  });
});
