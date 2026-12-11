import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { GRAFT_BIN as BIN } from "./_bin.js";

function runCli(args: string[], cwd: string, { expectStatus = 0 }: { expectStatus?: number } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(expectStatus, 0, `Expected exit ${expectStatus}, got 0 for: graft ${args.join(" ")}`);
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    assert.equal(
      e.status,
      expectStatus,
      `Expected exit ${expectStatus}, got ${e.status} for: graft ${args.join(" ")}\nstderr: ${e.stderr}`,
    );
    return { status: e.status, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("graft CLI binary contract & exit codes", () => {
  it("supports --version, --help, add, check --json (0 vs 1), pull conflict (2), and push --dry-run", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-cli-"));
    const master = path.join(root, "master");
    const consumer = path.join(root, "consumer");
    fs.mkdirSync(path.join(master, "lib"), { recursive: true });
    fs.mkdirSync(consumer, { recursive: true });

    git(["init", "-b", "main"], master);
    git(["config", "user.email", "cli@graft.dev"], master);
    git(["config", "user.name", "Graft CLI"], master);
    fs.writeFileSync(path.join(master, "lib/core.ts"), "export const mode = 'alpha';\n");
    git(["add", "."], master);
    git(["commit", "-m", "v1"], master);

    git(["init", "-b", "main"], consumer);

    try {
      const ver = runCli(["--version"], consumer);
      assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

      const help = runCli(["--help"], consumer);
      assert.ok(help.stdout.includes("graft add"));

      runCli(
        ["add", "lib", "--repo", "acme/master", "--local", "../master", "--from", "lib", "--to", "src/lib"],
        consumer,
      );

      // Clean check -> exit 0 + valid JSON
      const okCheck = runCli(["check", "--json"], consumer, { expectStatus: 0 });
      const parsedOk = JSON.parse(okCheck.stdout);
      assert.equal(parsedOk[0].state, "in-sync");

      // Local edit -> check exits 1, push --dry-run exits 0 without mutating master
      const localFile = path.join(consumer, "src/lib/core.ts");
      fs.writeFileSync(localFile, fs.readFileSync(localFile, "utf8").replace("alpha", "beta"));

      const driftCheck = runCli(["check", "--json"], consumer, { expectStatus: 1 });
      assert.equal(JSON.parse(driftCheck.stdout)[0].state, "local-edits");

      const dryPush = runCli(["push", "lib", "--dry-run"], consumer, { expectStatus: 0 });
      assert.ok(dryPush.stdout.includes("dry-run"));
      assert.ok(fs.readFileSync(path.join(master, "lib/core.ts"), "utf8").includes("alpha"));

      // Conflicting upstream edit -> pull exits 2 (merge conflict)
      fs.writeFileSync(path.join(master, "lib/core.ts"), "export const mode = 'gamma';\n");
      git(["add", "."], master);
      git(["commit", "-m", "gamma"], master);

      const conflictPull = runCli(["pull", "lib"], consumer, { expectStatus: 2 });
      assert.ok(conflictPull.stderr.includes("CONFLICT: core.ts"));

      // Color contract: NO_COLOR=1 disables ANSI even if FORCE_COLOR=1; FORCE_COLOR=1 enables ANSI
      const noColorHelp = execFileSync(process.execPath, [BIN, "--help"], {
        cwd: consumer,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "1" },
      });
      assert.ok(!/\x1b\[[0-9;]*m/.test(noColorHelp), "NO_COLOR=1 must strip all ANSI escape codes");

      const forceColorHelp = execFileSync(process.execPath, [BIN, "--help"], {
        cwd: consumer,
        encoding: "utf8",
        env: { ...process.env, NO_COLOR: "", FORCE_COLOR: "1" },
      });
      assert.ok(/\x1b\[[0-9;]*m/.test(forceColorHelp), "FORCE_COLOR=1 must emit ANSI styling");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("package.json builds dist/ via prepare so npx github:gwendall/graft always resolves bin", () => {
    const repoRoot = path.resolve(path.dirname(BIN), "..", "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      bin?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    assert.ok(pkg.scripts?.prepare?.includes("build"), "package.json must run build in prepare for git/npx installs");
    assert.ok(pkg.bin?.graft, "package.json must declare bin.graft");
    const binPath = path.resolve(repoRoot, pkg.bin!.graft!);
    assert.ok(fs.existsSync(binPath), `Built bin must exist at ${binPath}`);
  });
});
