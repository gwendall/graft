import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

export function runGit(args, cwd, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFailure) return null;
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err);
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr}`);
  }
}

export function runGitBuffer(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

export function getHeadCommit(repoDir) {
  return runGit(["rev-parse", "HEAD"], repoDir, { allowFailure: true });
}

export function getFileAtCommit(repoDir, commit, repoRelPath) {
  if (!commit) return null;
  const norm = repoRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return runGitBuffer(["show", `${commit}:${norm}`], repoDir);
}

export function isGitRepo(dir) {
  return Boolean(dir && fs.existsSync(dir) && runGit(["rev-parse", "--git-dir"], dir, { allowFailure: true }));
}

export function getRepoDirtyFiles(repoDir, subPath) {
  const args = ["status", "--porcelain"];
  if (subPath) args.push("--", subPath);
  const out = runGit(args, repoDir, { allowFailure: true });
  if (!out) return [];
  return out.split("\n").filter(Boolean);
}

function getCacheRoot() {
  return process.env.GRAFT_CACHE_DIR || path.join(os.homedir(), ".cache", "graft");
}

/**
 * Resolves a mount's source repository directory:
 * 1. If `mount.local` exists on disk (resolved relative to consumer `cwd`), use it directly.
 * 2. Otherwise, clone/fetch `mount.repo` (GitHub `owner/name`, `https://`, `git@`, or `file://`)
 *    into `~/.cache/graft/repos/<hash>` and checkout `ref`.
 */
export function resolveSourceRepo(cwd, mount, { fetchRemote = false } = {}) {
  if (mount.local) {
    const candidate = path.resolve(cwd, mount.local);
    if (fs.existsSync(candidate)) {
      return { dir: candidate, isLocalCheckout: true };
    }
  }

  const repoSpec = mount.repo;
  if (!repoSpec) {
    throw new Error("Mount must specify `local` path or `repo` (e.g. owner/name or git URL).");
  }

  // Allow direct local path inside `repo`
  if (
    repoSpec.startsWith("/") ||
    repoSpec.startsWith("./") ||
    repoSpec.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/.test(repoSpec)
  ) {
    const candidate = path.resolve(cwd, repoSpec);
    if (!fs.existsSync(candidate)) {
      throw new Error(`Source repo path does not exist: ${candidate}`);
    }
    return { dir: candidate, isLocalCheckout: true };
  }

  const url = repoSpec.includes("://") || repoSpec.startsWith("git@")
    ? repoSpec
    : `https://github.com/${repoSpec}.git`;
  const key = createHash("sha1").update(`${url}#${mount.ref || "main"}`).digest("hex").slice(0, 12);
  const cacheDir = path.join(getCacheRoot(), "repos", key);
  const ref = mount.ref || "main";

  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    runGit(["clone", "--depth", "20", "--branch", ref, url, cacheDir], os.tmpdir());
  } else if (fetchRemote) {
    runGit(["fetch", "origin", ref, "--depth", "20"], cacheDir);
    runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir);
  }

  return { dir: cacheDir, isLocalCheckout: false };
}

/**
 * Runs a real 3-way merge using `git merge-file -p` between base, local (ours), and upstream (theirs).
 * Normalizes EOLs cleanly and returns `{ content, conflict }`.
 */
export function threeWayMerge(baseText, oursText, theirsText, labels = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-merge-"));
  const basePath = path.join(tmpDir, "base");
  const oursPath = path.join(tmpDir, "ours");
  const theirsPath = path.join(tmpDir, "theirs");
  try {
    fs.writeFileSync(basePath, baseText.replace(/\r\n/g, "\n"), "utf8");
    fs.writeFileSync(oursPath, oursText.replace(/\r\n/g, "\n"), "utf8");
    fs.writeFileSync(theirsPath, theirsText.replace(/\r\n/g, "\n"), "utf8");
    try {
      const merged = execFileSync(
        "git",
        [
          "merge-file",
          "-p",
          "-L", labels.ours ?? "local",
          "-L", labels.base ?? "base",
          "-L", labels.theirs ?? "upstream",
          oursPath,
          basePath,
          theirsPath,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { content: merged, conflict: false };
    } catch (err) {
      if (typeof err?.status === "number" && err.status > 0 && err.stdout !== undefined) {
        return { content: String(err.stdout), conflict: true };
      }
      throw err;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
