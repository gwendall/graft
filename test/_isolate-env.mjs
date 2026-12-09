import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Unconditionally isolates GRAFT_CACHE_DIR and GRAFT_CONFIG_DIR into ephemeral per-process
 * temp folders so running `npm test` / `node --test` / `bun test` NEVER pollutes the
 * developer's real `~/.cache/graft` or `~/.config/graft` (even if those env vars are set
 * in the caller's shell). Set `GRAFT_TEST_KEEP_ENV=1` to opt out.
 */
if (process.env.GRAFT_TEST_KEEP_ENV !== "1") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-test-env-"));
  process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
  process.env.GRAFT_CONFIG_DIR = path.join(root, "config");

  process.on("exit", () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures at exit
    }
  });
}
