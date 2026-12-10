import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { addMount, checkMounts, pullMount, pushMount } from "../src/index.js";

const FILE_COUNT = 1000;
const FOLDER_COUNT = 50;

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-stress-"));
const master = path.join(root, "master");
const consumer = path.join(root, "consumer");

try {
  fs.mkdirSync(path.join(master, "kit"), { recursive: true });
  fs.mkdirSync(consumer, { recursive: true });

  git(["init", "-b", "main"], master);
  git(["config", "user.email", "stress@graft.dev"], master);
  git(["config", "user.name", "Graft Stress"], master);
  git(["init", "-b", "main"], consumer);

  // Generate 1,000 realistic files across 50 nested folders (TS, CSS, JSON, MD, binary)
  for (let i = 0; i < FILE_COUNT; i++) {
    const folder = path.join(master, "kit", `module-${String(i % FOLDER_COUNT).padStart(2, "0")}`);
    fs.mkdirSync(folder, { recursive: true });
    const mod = i % 10;
    if (mod === 0) {
      fs.writeFileSync(path.join(folder, `style-${i}.css`), `.item-${i} { opacity: 1; padding: ${i % 16}px; }\n`);
    } else if (mod === 1) {
      fs.writeFileSync(path.join(folder, `meta-${i}.json`), JSON.stringify({ id: i, enabled: true }) + "\n");
    } else if (mod === 2) {
      fs.writeFileSync(
        path.join(folder, `bin-${i}.bin`),
        Buffer.from([0x00, 0x01, i & 0xff, (i >> 8) & 0xff, 0xde, 0xad, 0xbe, 0xef]),
      );
    } else {
      const body = `export const ID_${i} = ${i};\nexport function compute${i}(x: number) {\n  return x + ${i};\n}\nexport const TAIL_${i} = "v1";\n`;
      fs.writeFileSync(path.join(folder, `comp-${i}.ts`), body);
    }
  }

  git(["add", "."], master);
  git(["commit", "-m", `seed ${FILE_COUNT} files`], master);

  // 1. Initial graft add (1,000 files)
  const tAdd0 = performance.now();
  const addRes = addMount(consumer, {
    name: "big-kit",
    repo: "acme/master",
    local: "../master",
    from: "kit",
    to: "vendor/kit",
  });
  const addMs = Math.round(performance.now() - tAdd0);
  assert.equal(addRes[0].updated.length, FILE_COUNT);

  // 2. Full drift check across 1,000 files
  const tCheck0 = performance.now();
  const checkRes = checkMounts(consumer);
  const checkMs = Math.round(performance.now() - tCheck0);
  assert.equal(checkRes[0].state, "in-sync");

  // 3. 10 upstream updates + 5 non-overlapping local edits -> 3-way merge pull
  for (let i = 3; i < 3 + 10 * 10; i += 10) {
    const folder = `module-${String(i % FOLDER_COUNT).padStart(2, "0")}`;
    const up = path.join(master, "kit", folder, `comp-${i}.ts`);
    fs.writeFileSync(up, fs.readFileSync(up, "utf8").replace('TAIL_' + i + ' = "v1"', 'TAIL_' + i + ' = "v2"'));
  }
  git(["add", "."], master);
  git(["commit", "-m", "update 10 files"], master);

  for (let k = 0; k < 5; k++) {
    const i = 3 + k * 10;
    const folder = `module-${String(i % FOLDER_COUNT).padStart(2, "0")}`;
    const loc = path.join(consumer, "vendor/kit", folder, `comp-${i}.ts`);
    fs.writeFileSync(loc, fs.readFileSync(loc, "utf8").replace(`ID_${i} = ${i}`, `ID_${i} = ${i + 10000}`));
  }

  const tPull0 = performance.now();
  const pullRes = pullMount(consumer, "big-kit");
  const pullMs = Math.round(performance.now() - tPull0);
  assert.equal(pullRes[0].merged.length, 5);
  assert.equal(pullRes[0].updated.length, 5);
  assert.equal(pullRes[0].conflicts.length, 0);

  // 4. Push 5 merged local fixes back upstream
  const tPush0 = performance.now();
  const pushRes = pushMount(consumer, "big-kit", { commitMessage: "upstream 5 fixes" });
  const pushMs = Math.round(performance.now() - tPush0);
  assert.equal(pushRes[0].pushed.length, 5);
  assert.equal(checkMounts(consumer)[0].state, "in-sync");

  const report = {
    platform: process.platform,
    node: process.version,
    files: FILE_COUNT,
    timingsMs: { addMs, checkMs, pullMs, pushMs },
  };
  console.log(JSON.stringify(report, null, 2));

  // Hard performance guardrails (generous enough for slow Windows CI VMs while catching O(n^2) regressions)
  assert.ok(addMs < 15000, `addMs too slow: ${addMs}ms`);
  assert.ok(checkMs < 10000, `checkMs too slow: ${checkMs}ms`);
  assert.ok(pullMs < 10000, `pullMs too slow: ${pullMs}ms`);
  assert.ok(pushMs < 10000, `pushMs too slow: ${pushMs}ms`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
