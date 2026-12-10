import fs from "node:fs";
import path from "node:path";

/**
 * Resolves repository root, compiled `dist/bin/graft.js`, package version, and forge server script
 * identically whether running compiled `dist-test/test/*.js` (Node 20/22) or source `test/*.ts` (Bun).
 */
const fromCompiledRoot = path.resolve(import.meta.dirname, "../..");
const fromSourceRoot = path.resolve(import.meta.dirname, "..");
export const REPO_ROOT = fs.existsSync(path.join(fromCompiledRoot, "package.json"))
  ? fromCompiledRoot
  : fromSourceRoot;

export const GRAFT_BIN = path.join(REPO_ROOT, "dist/bin/graft.js");
export const PKG_VERSION: string = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

const compiledForgeServer = path.join(import.meta.dirname, "_forge-server.js");
const sourceForgeServer = path.join(import.meta.dirname, "_forge-server.ts");
export const FORGE_SERVER_SCRIPT = fs.existsSync(compiledForgeServer) ? compiledForgeServer : sourceForgeServer;
