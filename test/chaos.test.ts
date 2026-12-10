import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  addMount,
  checkMounts,
  hashCanonicalBuffer,
  pullMount,
  pushMount,
  stampProvenanceHeader,
  stripProvenanceHeader,
  watchMounts,
  type WatchEvent,
} from "../src/index.js";

process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  git(["config", "user.email", "chaos@graft.dev"], dir);
  git(["config", "user.name", "Graft Chaos"], dir);
}

describe("graft security & path traversal guards", () => {
  it("rejects ../ traversal, absolute paths, and NUL bytes in from/to", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-sec-"));
    const master = path.join(root, "master");
    const consumer = path.join(root, "consumer");
    initGitRepo(master);
    initGitRepo(consumer);
    try {
      assert.throws(() =>
        addMount(consumer, {
          name: "bad-to",
          repo: "test/master",
          local: "../master",
          from: "src",
          to: "../../outside",
        }),
        /Unsafe|escapes|Invalid/,
      );
      assert.throws(() =>
        addMount(consumer, {
          name: "bad-from",
          repo: "test/master",
          local: "../master",
          from: "../../etc",
          to: "vendor/x",
        }),
        /Unsafe|escapes|Invalid/,
      );
      assert.throws(() =>
        addMount(consumer, {
          name: "abs-to",
          repo: "test/master",
          local: "../master",
          from: "src",
          to: path.resolve(root, "abs-target"),
        }),
        /relative|Invalid/,
      );
      assert.throws(() =>
        addMount(consumer, {
          name: "nul-to",
          repo: "test/master",
          local: "../master",
          from: "src",
          to: "vendor/\0evil",
        }),
        /NUL|Invalid/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("graft cross-language, encoding & OS edge cases", () => {
  it("preserves CSS block comments, @charset, <?xml?>, <!DOCTYPE>, BOM, CRLF, empty files, and binaries", () => {
    const meta = { repo: "acme/kit", sourceRelPath: "src/file", commit: "1234567890abcdef" };

    // Plain CSS uses /* ... */ and keeps @charset on line 1
    const css = '@charset "UTF-8";\n.btn { color: red; }\n';
    const stampedCss = stampProvenanceHeader(css, "styles.css", meta);
    assert.ok(stampedCss.startsWith('@charset "UTF-8";\n/* @graft-source '));
    assert.ok(!stampedCss.includes("// @graft-source"));
    assert.equal(stripProvenanceHeader(stampedCss, "styles.css"), css);

    // XML/SVG keeps <?xml ...?> on line 1
    const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg></svg>\n';
    const stampedSvg = stampProvenanceHeader(svg, "icon.svg", meta);
    assert.ok(stampedSvg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!-- @graft-source '));
    assert.equal(stripProvenanceHeader(stampedSvg, "icon.svg"), svg);

    // HTML keeps <!DOCTYPE html> on line 1
    const html = "<!DOCTYPE html>\n<html><body>hi</body></html>\n";
    const stampedHtml = stampProvenanceHeader(html, "index.html", meta);
    assert.ok(stampedHtml.startsWith("<!DOCTYPE html>\n<!-- @graft-source "));
    assert.equal(stripProvenanceHeader(stampedHtml, "index.html"), html);

    // UTF-8 BOM preserved
    const bomTs = "\uFEFFexport const ok = true;\n";
    const stampedBom = stampProvenanceHeader(bomTs, "bom.ts", meta);
    assert.ok(stampedBom.startsWith("\uFEFF// @graft-source "));
    assert.equal(stripProvenanceHeader(stampedBom, "bom.ts"), bomTs);

    // Empty 0-byte file stays empty
    assert.equal(stampProvenanceHeader("", "empty.ts", meta), "");

    // CRLF vs LF produces IDENTICAL canonical hash (zero Windows <-> macOS phantom drift)
    const lfBuf = Buffer.from("export const a = 1;\nexport const b = 2;\n", "utf8");
    const crlfBuf = Buffer.from("export const a = 1;\r\nexport const b = 2;\r\n", "utf8");
    assert.equal(hashCanonicalBuffer(lfBuf, "x.ts"), hashCanonicalBuffer(crlfBuf, "x.ts"));
  });

  it("handles Unicode/spaces paths, binary PNGs, symlinks, empty files, and executable scripts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-fs-"));
    const master = path.join(root, "master");
    const consumer = path.join(root, "consumer");
    initGitRepo(master);
    initGitRepo(consumer);
    try {
      const srcBase = path.join(master, "shared/kit");
      const weirdDir = path.join(srcBase, "café (v2)/[id]");
      fs.mkdirSync(weirdDir, { recursive: true });

      fs.writeFileSync(path.join(weirdDir, "naïve file.ts"), '"use client";\nexport const v = 42;\n');
      fs.writeFileSync(path.join(srcBase, "empty.ts"), "");
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      fs.writeFileSync(path.join(srcBase, "pixel.png"), pngBytes);

      const scriptPath = path.join(srcBase, "run.sh");
      fs.writeFileSync(scriptPath, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });

      // Create a dangling symlink inside source tree (must never crash!)
      if (process.platform !== "win32") {
        fs.symlinkSync("/non-existent-target-for-chaos-test", path.join(srcBase, "dangling-link.ts"));
      }

      git(["add", "."], master);
      git(["commit", "-m", "chaos fixtures"], master);

      addMount(consumer, {
        name: "kit",
        repo: "acme/master",
        local: "../master",
        from: "shared/kit",
        to: "vendor/kit",
      });

      const dstWeird = path.join(consumer, "vendor/kit/café (v2)/[id]/naïve file.ts");
      assert.ok(fs.existsSync(dstWeird));
      assert.ok(fs.readFileSync(dstWeird, "utf8").includes('"use client";'));

      // Empty file stayed 0 bytes
      assert.equal(fs.statSync(path.join(consumer, "vendor/kit/empty.ts")).size, 0);

      // Binary PNG is bit-for-bit identical
      assert.deepEqual(fs.readFileSync(path.join(consumer, "vendor/kit/pixel.png")), pngBytes);

      // Dangling symlink was skipped cleanly
      assert.ok(!fs.existsSync(path.join(consumer, "vendor/kit/dangling-link.ts")));

      // Executable bit preserved on POSIX
      if (process.platform !== "win32") {
        const mode = fs.statSync(path.join(consumer, "vendor/kit/run.sh")).mode;
        assert.ok((mode & 0o111) !== 0, "Expected executable bit preserved on run.sh");
      }

      // Simulate Windows CRLF checkout in consumer -> still in-sync!
      const rawWeird = fs.readFileSync(dstWeird, "utf8");
      fs.writeFileSync(dstWeird, rawWeird.replace(/\n/g, "\r\n"));
      assert.equal(checkMounts(consumer)[0].state, "in-sync");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("graft multi-consumer triangle, deletion safety & remote bare clone", () => {
  it("syncs cleanly across 1 master and 3 independent consumer repos (push + 3-way merge + fast-forward)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-tri-"));
    const master = path.join(root, "master");
    const appA = path.join(root, "app-a");
    const appB = path.join(root, "app-b");
    const appC = path.join(root, "app-c");
    initGitRepo(master);
    initGitRepo(appA);
    initGitRepo(appB);
    initGitRepo(appC);

    try {
      fs.mkdirSync(path.join(master, "kit"), { recursive: true });
      fs.writeFileSync(
        path.join(master, "kit/chat.ts"),
        "export const VERSION = 1;\nexport function render() {\n  return 'ok';\n}\nexport const FOOTER = 'end';\n",
      );
      fs.writeFileSync(path.join(master, "kit/obsolete.ts"), "export const old = true;\n");
      git(["add", "."], master);
      git(["commit", "-m", "v1"], master);

      for (const app of [appA, appB, appC]) {
        addMount(app, {
          name: "kit",
          repo: "acme/master",
          local: "../master",
          from: "kit",
          to: "src/kit",
        });
      }

      // app-a fixes line 1 + adds a new helper + deletes obsolete.ts, then pushes upstream!
      const aChat = path.join(appA, "src/kit/chat.ts");
      fs.writeFileSync(aChat, fs.readFileSync(aChat, "utf8").replace("VERSION = 1", "VERSION = 2"));
      fs.writeFileSync(path.join(appA, "src/kit/helper.ts"), "export const helper = () => 99;\n");
      fs.unlinkSync(path.join(appA, "src/kit/obsolete.ts"));

      const pushed = pushMount(appA, "kit", { commitMessage: "feat(kit): bump version, add helper, drop obsolete" });
      assert.deepEqual(pushed[0].pushed, ["chat.ts"]);
      assert.deepEqual(pushed[0].added, ["helper.ts"]);
      assert.deepEqual(pushed[0].deleted, ["obsolete.ts"]);

      // app-b had its own local edit on line 5 (FOOTER) AND modified obsolete.ts locally
      const bChat = path.join(appB, "src/kit/chat.ts");
      fs.writeFileSync(bChat, fs.readFileSync(bChat, "utf8").replace("FOOTER = 'end'", "FOOTER = 'custom-b'"));
      const bObs = path.join(appB, "src/kit/obsolete.ts");
      fs.writeFileSync(bObs, fs.readFileSync(bObs, "utf8").replace("true", "false"));

      const pulledB = pullMount(appB, "kit");
      assert.deepEqual(pulledB[0].merged, ["chat.ts"]);
      assert.deepEqual(pulledB[0].conflicts, []);
      assert.ok(fs.readFileSync(bChat, "utf8").includes("VERSION = 2"));
      assert.ok(fs.readFileSync(bChat, "utf8").includes("FOOTER = 'custom-b'"));
      // Locally modified obsolete.ts MUST NOT be silently destroyed!
      assert.ok(pulledB[0].keptLocal.includes("obsolete.ts"));
      assert.ok(fs.existsSync(bObs));

      // app-c had no local edits -> clean fast-forward + obsolete.ts removed automatically
      const pulledC = pullMount(appC, "kit");
      assert.ok(pulledC[0].updated.includes("chat.ts"));
      assert.ok(pulledC[0].updated.includes("helper.ts"));
      assert.ok(pulledC[0].removed.includes("obsolete.ts"));
      assert.ok(!fs.existsSync(path.join(appC, "src/kit/obsolete.ts")));
      assert.equal(checkMounts(appC)[0].state, "in-sync");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("clones and fetches from a real remote bare Git repository (no local sibling)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-remote-"));
    const bare = path.join(root, "remote.git");
    const work = path.join(root, "author");
    const consumer = path.join(root, "consumer");
    const cacheDir = path.join(root, "cache");
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = cacheDir;

    try {
      fs.mkdirSync(bare, { recursive: true });
      git(["init", "--bare", "-b", "main"], bare);
      initGitRepo(work);
      initGitRepo(consumer);

      const remoteUrl = pathToFileURL(bare).href;
      git(["remote", "add", "origin", remoteUrl], work);
      fs.mkdirSync(path.join(work, "pkg/src"), { recursive: true });
      fs.writeFileSync(path.join(work, "pkg/src/mod.ts"), "export const step = 1;\n");
      git(["add", "."], work);
      git(["commit", "-m", "v1"], work);
      git(["push", "-u", "origin", "main"], work);

      // Consumer uses ONLY remote URL (no `local` path!)
      addMount(consumer, {
        name: "pkg",
        repo: remoteUrl,
        from: "pkg/src",
        to: "vendor/pkg",
      });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/pkg/mod.ts"), "utf8").includes("step = 1"));
      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync");

      // Author pushes v2 to bare remote
      fs.writeFileSync(path.join(work, "pkg/src/mod.ts"), "export const step = 2;\n");
      git(["add", "."], work);
      git(["commit", "-m", "v2"], work);
      git(["push", "origin", "main"], work);

      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "behind");
      pullMount(consumer, "pkg", { fetchRemote: true });
      assert.ok(fs.readFileSync(path.join(consumer, "vendor/pkg/mod.ts"), "utf8").includes("step = 2"));
      assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync");
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles rapid burst edits, subfolder creation, and deletions under watchMounts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-watch-storm-"));
    const master = path.join(root, "master");
    const consumer = path.join(root, "consumer");
    initGitRepo(master);
    initGitRepo(consumer);
    let handle = null;

    try {
      fs.mkdirSync(path.join(master, "src"), { recursive: true });
      fs.writeFileSync(path.join(master, "src/index.ts"), "export const n = 0;\n");
      git(["add", "."], master);
      git(["commit", "-m", "init"], master);

      addMount(consumer, {
        name: "src",
        repo: "acme/master",
        local: "../master",
        from: "src",
        to: "vendor/src",
      });

      const events: WatchEvent[] = [];
      handle = watchMounts(consumer, { mountName: "src", onEvent: (ev) => events.push(ev) });
      await new Promise((r) => setTimeout(r, 120));

      // Burst 20 rapid edits to the same file + new nested file
      for (let i = 1; i <= 20; i++) {
        fs.writeFileSync(path.join(master, "src/index.ts"), `export const n = ${i};\n`);
      }
      fs.mkdirSync(path.join(master, "src/nested"), { recursive: true });
      fs.writeFileSync(path.join(master, "src/nested/leaf.ts"), "export const leaf = true;\n");

      await new Promise((r) => setTimeout(r, 450));

      assert.ok(fs.readFileSync(path.join(consumer, "vendor/src/index.ts"), "utf8").includes("n = 20"));
      assert.ok(fs.existsSync(path.join(consumer, "vendor/src/nested/leaf.ts")));
      assert.equal(events.filter((e) => e.type === "error").length, 0);
    } finally {
      handle?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
