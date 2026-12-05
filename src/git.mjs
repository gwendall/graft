import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { normalizeRepoKey, resolveLocalLink } from "./links.mjs";

export function runGit(args, cwd, { allowFailure = false, env = undefined } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : process.env,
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

export function getGitVersion() {
  return runGit(["--version"], os.tmpdir(), { allowFailure: true });
}

export function getHeadCommit(repoDir) {
  return runGit(["rev-parse", "HEAD"], repoDir, { allowFailure: true });
}

export function getCurrentBranch(repoDir) {
  return runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir, { allowFailure: true });
}

export function hasRemote(repoDir, remoteName = "origin") {
  return Boolean(runGit(["remote", "get-url", remoteName], repoDir, { allowFailure: true }));
}

export function getRemoteUrl(repoDir, remoteName = "origin") {
  return runGit(["remote", "get-url", remoteName], repoDir, { allowFailure: true });
}

export function detectRepoSlug(repoDir) {
  const url = getRemoteUrl(repoDir, "origin");
  if (!url) return null;
  return normalizeRepoKey(url);
}

/**
 * Detects the default branch of a local checkout or remote repo (`main`, `master`, `develop`, etc.).
 */
export function detectDefaultBranch({ localDir = null, repoSpec = null } = {}) {
  if (localDir) {
    if (!isGitRepo(localDir)) return "main";
    const cur = getCurrentBranch(localDir);
    if (cur && cur !== "HEAD") return cur;
    const sym = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], localDir, { allowFailure: true });
    if (sym && sym.includes("/")) return sym.split("/").slice(1).join("/");
    if (resolveRefCommit(localDir, "main")) return "main";
    if (resolveRefCommit(localDir, "master")) return "master";
    return "main";
  }

  if (repoSpec && (repoSpec.includes("/") || repoSpec.includes(":"))) {
    const candidates = expandRepoCandidates(repoSpec);
    const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
    for (const url of candidates) {
      const out = runGit(["ls-remote", "--symref", url, "HEAD"], os.tmpdir(), {
        allowFailure: true,
        env: gitEnv,
      });
      if (out) {
        const match = out.match(/ref:\s+refs\/heads\/([^\s\t]+)\s+HEAD/);
        if (match) return match[1];
      }
    }
  }

  return "main";
}

/**
 * Fetches `origin/<branch>` if that branch already exists on remote, returning `"origin/<branch>"` or `null`.
 */
export function fetchRemoteBranchIfExists(repoDir, branch) {
  if (!branch || !hasRemote(repoDir, "origin")) return null;
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const ok = runGit(["fetch", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], repoDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (ok === null) return null;
  return resolveRefCommit(repoDir, `origin/${branch}`) ? `origin/${branch}` : null;
}

export function resolveRefCommit(repoDir, ref) {
  if (!ref) return null;
  return runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoDir, { allowFailure: true });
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

export function isCommitSha(ref) {
  return typeof ref === "string" && /^[0-9a-f]{40}$/i.test(ref.trim());
}

export function getCacheRoot() {
  return process.env.GRAFT_CACHE_DIR || path.join(os.homedir(), ".cache", "graft");
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Atomic cross-process directory lock so concurrent agents/terminals never corrupt
 * the shared Git cache (`~/.cache/graft/repos/<key>`).
 */
export function withCacheLock(lockName, fn, { timeoutMs = 30_000, staleMs = 120_000 } = {}) {
  const locksDir = path.join(getCacheRoot(), "locks");
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = path.join(locksDir, `${lockName}.lock`);
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(path.join(lockPath, "pid"), `${process.pid}\n`, "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25 + Math.floor(Math.random() * 50));
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for graft cache lock (${lockPath}).`);
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockPath, { recursive: true, force: true });
    } catch {
      // ignore unlock cleanup failures
    }
  }
}

/**
 * Expands a repo specifier into ordered clone URL candidates supporting HTTPS <-> SSH fallback.
 */
export function expandRepoCandidates(repoSpec) {
  if (!repoSpec || typeof repoSpec !== "string") return [];
  const s = repoSpec.trim();
  if (s.includes("://") || s.startsWith("git@")) return [s];

  const preferSsh = String(process.env.GRAFT_GIT_PROTOCOL || "").toLowerCase() === "ssh";
  if (s.startsWith("gitlab:")) {
    const slug = s.slice("gitlab:".length).replace(/\.git$/i, "");
    const httpsUrl = `https://gitlab.com/${slug}.git`;
    const sshUrl = `git@gitlab.com:${slug}.git`;
    return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
  }
  if (s.startsWith("bitbucket:")) {
    const slug = s.slice("bitbucket:".length).replace(/\.git$/i, "");
    const httpsUrl = `https://bitbucket.org/${slug}.git`;
    const sshUrl = `git@bitbucket.org:${slug}.git`;
    return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
  }
  const slug = (s.startsWith("github:") ? s.slice("github:".length) : s).replace(/\.git$/i, "");
  const httpsUrl = `https://github.com/${slug}.git`;
  const sshUrl = `git@github.com:${slug}.git`;
  return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
}

export function formatPrUrl(remoteUrl, branch) {
  if (!remoteUrl || !branch) return null;
  const encBranch = encodeURIComponent(branch);
  const gh = remoteUrl.match(/(?:github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (gh) return `https://github.com/${gh[1]}/pull/new/${encBranch}`;
  const gl = remoteUrl.match(/(?:gitlab\.com[:/])(.+?)(?:\.git)?$/i);
  if (gl) return `https://gitlab.com/${gl[1]}/-/merge_requests/new?merge_request[source_branch]=${encBranch}`;
  return null;
}

function cloneRefIntoCache(candidates, ref, cacheDir) {
  let lastErr = null;
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };

  for (const url of candidates) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    try {
      if (isCommitSha(ref)) {
        fs.mkdirSync(cacheDir, { recursive: true });
        runGit(["init"], cacheDir, { env: gitEnv });
        runGit(["remote", "add", "origin", url], cacheDir, { env: gitEnv });
        const fetchedSha = runGit(["fetch", "--depth", "1", "origin", ref], cacheDir, {
          allowFailure: true,
          env: gitEnv,
        });
        if (fetchedSha === null) {
          // Older Git servers or bare local repos without allowReachableSHA1InWant: fetch full repo
          runGit(["fetch", "origin"], cacheDir, { env: gitEnv });
        }
        runGit(["checkout", "--force", ref], cacheDir, { env: gitEnv });
      } else {
        const cloned = runGit(["clone", "--depth", "20", "--branch", ref, url, cacheDir], os.tmpdir(), {
          allowFailure: true,
          env: gitEnv,
        });
        if (cloned === null) {
          // Fallback: ref might be a short SHA or unadvertised ref; try standard clone + checkout
          fs.rmSync(cacheDir, { recursive: true, force: true });
          runGit(["clone", url, cacheDir], os.tmpdir(), { env: gitEnv });
          const checked = runGit(["checkout", "--force", ref], cacheDir, { allowFailure: true, env: gitEnv });
          if (checked === null) {
            const actualDefault = getCurrentBranch(cacheDir);
            throw new Error(
              `Ref "${ref}" not found in "${url}"${actualDefault && actualDefault !== "HEAD" ? ` (default branch is "${actualDefault}"). Pass --ref ${actualDefault}` : ""}.`,
            );
          }
        }
      }
      return;
    } catch (err) {
      lastErr = err;
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  throw lastErr || new Error(`Failed to clone ${candidates.join(" or ")} at ref ${ref}`);
}

function fetchRefInCache(cacheDir, ref) {
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  if (isCommitSha(ref)) {
    const ok = resolveRefCommit(cacheDir, ref);
    if (!ok) {
      const fetched = runGit(["fetch", "--depth", "1", "origin", ref], cacheDir, {
        allowFailure: true,
        env: gitEnv,
      });
      if (fetched === null) {
        runGit(["fetch", "origin"], cacheDir, { env: gitEnv });
      }
    }
    runGit(["checkout", "--force", ref], cacheDir, { env: gitEnv });
    return;
  }

  const fetched = runGit(["fetch", "origin", ref, "--depth", "20"], cacheDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (fetched === null) {
    runGit(["fetch", "origin"], cacheDir, { env: gitEnv });
    const target = resolveRefCommit(cacheDir, `origin/${ref}`) || resolveRefCommit(cacheDir, ref);
    if (!target) {
      throw new Error(`Ref "${ref}" not found in upstream repository.`);
    }
    runGit(["checkout", "--force", target], cacheDir, { env: gitEnv });
    return;
  }
  runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir, { env: gitEnv });
}

/**
 * Ensures `commit` is available in `repoDir`'s Git object database so 3-way merge
 * always finds the true common ancestor even when a shallow cache is >20 commits behind.
 */
export function ensureCommitAvailable(repoDir, commit) {
  if (!commit || commit === "local") return false;
  if (resolveRefCommit(repoDir, commit)) return true;
  if (!hasRemote(repoDir, "origin")) return false;

  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const targeted = runGit(["fetch", "--depth", "1", "origin", commit], repoDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (targeted !== null && resolveRefCommit(repoDir, commit)) return true;

  const isShallow = runGit(["rev-parse", "--is-shallow-repository"], repoDir, { allowFailure: true }) === "true";
  if (isShallow) {
    runGit(["fetch", "--unshallow", "origin"], repoDir, { allowFailure: true, env: gitEnv });
  } else {
    runGit(["fetch", "origin"], repoDir, { allowFailure: true, env: gitEnv });
  }
  return Boolean(resolveRefCommit(repoDir, commit));
}

/**
 * Runs `fn(worktreeDir)` inside an isolated ephemeral Git worktree and always cleans it up.
 * Never mutates the main checkout's active branch or dirty files.
 */
export function withTempWorktree(repoDir, { ref = "HEAD", branch = null }, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-wt-"));
  // git worktree add expects a non-existing target path or empty dir; remove empty dir first
  fs.rmSync(tmpDir, { recursive: true, force: true });
  const args = branch
    ? ["worktree", "add", "--force", "-B", branch, tmpDir, ref]
    : ["worktree", "add", "--force", "--detach", tmpDir, ref];
  runGit(args, repoDir);
  try {
    return fn(tmpDir);
  } finally {
    runGit(["worktree", "remove", "--force", tmpDir], repoDir, { allowFailure: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    runGit(["worktree", "prune"], repoDir, { allowFailure: true });
  }
}

/**
 * Resolves a mount's source repository directory:
 * 1. Layered local links (`--local`, `GRAFT_LOCAL_<NAME>`, `.graft.local.json`, `~/.config/graft/links.json`, or `mount.local`)
 * 2. Direct local path in `mount.repo`
 * 3. Process-locked remote Git clone/fetch cache (`~/.cache/graft/repos/<hash>`) with HTTPS/SSH fallback and branch/tag/SHA support.
 */
export function resolveSourceRepo(
  cwd,
  mount,
  { mountName = "", fetchRemote = false, allowClone = fetchRemote, localOverride = null } = {},
) {
  const localHit = resolveLocalLink(cwd, mountName, mount, { localOverride });
  if (localHit) {
    return { dir: localHit.dir, isLocalCheckout: true, resolvedVia: localHit.via };
  }

  const repoSpec = mount.repo;
  if (!repoSpec) {
    throw new Error(
      `Mount "${mountName}" has no source configured. Provide --repo <owner/repo> or run \`graft link ${mountName} <path>\`.`,
    );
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
    return { dir: candidate, isLocalCheckout: true, resolvedVia: "repo-path" };
  }

  const candidates = expandRepoCandidates(repoSpec);
  const ref = mount.ref || "main";
  const key = createHash("sha1").update(`${normalizeRepoKey(repoSpec)}#${ref}`).digest("hex").slice(0, 12);
  const cacheDir = path.join(getCacheRoot(), "repos", key);

  withCacheLock(`repo-${key}`, () => {
    if (!fs.existsSync(path.join(cacheDir, ".git"))) {
      if (!allowClone) {
        throw new Error(
          `Upstream "${repoSpec}" is not cached locally yet. Pass --fetch (or run \`graft pull\`) to clone it, or link a local checkout with \`graft link ${mountName || repoSpec} <path>\`.`,
        );
      }
      cloneRefIntoCache(candidates, ref, cacheDir);
    } else if (fetchRemote) {
      fetchRefInCache(cacheDir, ref);
    }
  });

  return { dir: cacheDir, isLocalCheckout: false, resolvedVia: "remote-cache" };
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
