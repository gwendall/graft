import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isFileRepoUrl, isLocalRepoPath } from "./files.mjs";
import { normalizeRepoKey, resolveLocalLink } from "./links.mjs";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export function runGit(args, cwd, { allowFailure = false, env = undefined } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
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
      maxBuffer: GIT_MAX_BUFFER,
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
 * Resolves Git author/committer env vars for committing in `targetRepoDir`.
 * If `targetRepoDir` (e.g. a remote cache clone) has no configured `user.name`/`user.email`,
 * inherits them from `fallbackCwd` (the consumer repo) so per-repo identities and CI runners just work.
 */
export function resolveCommitAuthorEnv(targetRepoDir, fallbackCwd) {
  const targetName = runGit(["config", "user.name"], targetRepoDir, { allowFailure: true });
  const targetEmail = runGit(["config", "user.email"], targetRepoDir, { allowFailure: true });
  if (targetName && targetEmail) return undefined;

  const fallbackName =
    targetName ||
    process.env.GIT_AUTHOR_NAME ||
    (fallbackCwd && isGitRepo(fallbackCwd) ? runGit(["config", "user.name"], fallbackCwd, { allowFailure: true }) : null);
  const fallbackEmail =
    targetEmail ||
    process.env.GIT_AUTHOR_EMAIL ||
    (fallbackCwd && isGitRepo(fallbackCwd) ? runGit(["config", "user.email"], fallbackCwd, { allowFailure: true }) : null);

  if (!fallbackName || !fallbackEmail) {
    throw new Error(
      `Git author identity not configured. Set user.name and user.email (e.g. \`git config user.name "Your Name"\` and \`git config user.email "you@example.com"\`).`,
    );
  }

  return {
    GIT_AUTHOR_NAME: fallbackName,
    GIT_AUTHOR_EMAIL: fallbackEmail,
    GIT_COMMITTER_NAME: fallbackName,
    GIT_COMMITTER_EMAIL: fallbackEmail,
  };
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
    assertSafeRepoSpec(repoSpec);
    const candidates = expandRepoCandidates(repoSpec);
    const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
    for (const url of candidates) {
      const out = runGit(["ls-remote", "--symref", "--", url, "HEAD"], os.tmpdir(), {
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
  const ok = runGit(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], repoDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (ok === null) return null;
  return resolveRefCommit(repoDir, `origin/${branch}`) ? `origin/${branch}` : null;
}

export function resolveRefCommit(repoDir, ref) {
  if (!ref) return null;
  if (typeof ref !== "string" || ref.startsWith("-")) return null;
  if (ref.startsWith("refs/")) {
    return runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoDir, { allowFailure: true });
  }
  // Consistent branch-before-tag precedence across local checkouts, clones, and fetches
  return (
    runGit(["rev-parse", "--verify", `refs/heads/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
    runGit(["rev-parse", "--verify", `refs/remotes/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
    runGit(["rev-parse", "--verify", `refs/tags/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
    runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoDir, { allowFailure: true })
  );
}

export function isAncestorCommit(repoDir, ancestor, descendant) {
  if (!ancestor || !descendant || ancestor === descendant) return false;
  return runGit(["merge-base", "--is-ancestor", ancestor, descendant], repoDir, { allowFailure: true }) !== null;
}

export function getFileAtCommit(repoDir, commit, repoRelPath) {
  if (!commit) return null;
  assertSafeGitCommit(commit);
  if (commit === "local") return null;
  const norm = repoRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return runGitBuffer(["show", `${commit}:${norm}`], repoDir);
}

export function isGitRepo(dir) {
  return Boolean(dir && fs.existsSync(dir) && runGit(["rev-parse", "--git-dir"], dir, { allowFailure: true }));
}

export function isBareGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return runGit(["rev-parse", "--is-bare-repository"], dir, { allowFailure: true }) === "true";
}

export function getRepoDirtyFiles(repoDir, subPath) {
  if (isBareGitRepo(repoDir)) return [];
  const args = ["-c", "core.quotepath=false", "status", "--porcelain"];
  if (subPath) args.push("--", subPath);
  const out = runGit(args, repoDir, { allowFailure: true });
  if (!out) return [];
  return out.split("\n").filter(Boolean);
}

/**
 * Returns the subset of `repoPaths` (repo-relative POSIX paths) that are ignored by `.gitignore`
 * (already-tracked paths in the Git index are automatically excluded by `git check-ignore`).
 */
export function findIgnoredRepoPaths(repoDir, repoPaths) {
  const unique = [...new Set(repoPaths.filter(Boolean))];
  if (unique.length === 0) return [];
  const ignored = [];
  const CHUNK = 100;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const out = runGit(["-c", "core.quotepath=false", "check-ignore", "--", ...chunk], repoDir, {
      allowFailure: true,
    });
    if (out) {
      for (const line of out.split(/\r?\n/)) {
        if (line) ignored.push(line);
      }
    }
  }
  return ignored;
}

export function isCommitSha(ref) {
  return typeof ref === "string" && /^[0-9a-f]{40}$/i.test(ref.trim());
}

/**
 * Validates that a commit value from `graft.json` is either `"local"` or a 40-char hex SHA
 * (blocks Git option injection such as `--upload-pack=...`).
 */
export function assertSafeGitCommit(commit) {
  if (commit === null || commit === undefined) return;
  if (typeof commit !== "string" || (commit !== "local" && !/^[0-9a-f]{7,40}$/i.test(commit))) {
    throw new Error(`Unsafe Git commit "${String(commit)}": must be a hexadecimal commit SHA or "local".`);
  }
}

/**
 * Validates that a Git ref (branch, tag, SHA, or `refs/...`) cannot inject CLI options into Git.
 */
export function assertSafeGitRef(ref) {
  if (typeof ref !== "string" || ref.trim().length === 0) {
    throw new Error("Invalid Git ref: must be a non-empty string.");
  }
  if (ref.startsWith("-") || /[\s\0~^:?*[\\]/.test(ref) || ref.includes("..") || ref.includes("@{")) {
    throw new Error(`Unsafe Git ref "${ref}": must not start with "-" or contain unsafe ref characters.`);
  }
}

/**
 * Validates a repository URL or shorthand slug against Git option injection and unsafe URL schemes.
 */
export function assertSafeRepoSpec(repoSpec) {
  if (typeof repoSpec !== "string" || repoSpec.trim().length === 0) {
    throw new Error("Invalid repo specifier: must be a non-empty string.");
  }
  const s = repoSpec.trim();
  if (s.startsWith("-") || s.includes("\0") || /\s/.test(s)) {
    throw new Error(`Unsafe repo specifier "${repoSpec}": must not start with "-" or contain whitespace.`);
  }
  if (s.includes("://")) {
    if (!/^(?:https?|ssh|git|file):\/\//i.test(s)) {
      throw new Error(`Unsupported repo URL scheme in "${repoSpec}": allowed schemes are https://, http://, ssh://, git://, file://.`);
    }
    if (/^ssh:\/\/(?:[^/]*@)?-/i.test(s)) {
      throw new Error(`Unsafe SSH hostname in "${repoSpec}": hostname must not start with "-".`);
    }
  }
  if (/^git@-/i.test(s)) {
    throw new Error(`Unsafe SSH hostname in "${repoSpec}": hostname must not start with "-".`);
  }
}

/**
 * Validates a Git branch name up front so leading `-` (option injection) or malformed refs
 * produce a clear error instead of raw `git branch` usage text.
 */
export function assertValidBranchName(branch) {
  if (typeof branch !== "string" || branch.trim().length === 0) {
    throw new Error("Invalid branch name: must be a non-empty string.");
  }
  if (branch.startsWith("-")) {
    throw new Error(`Invalid branch name "${branch}": branch names cannot start with "-".`);
  }
  if (branch.startsWith("refs/")) {
    throw new Error(
      `Invalid branch name "${branch}": pass a short branch name without the "refs/" prefix (e.g. "${branch.replace(/^refs\/heads\//, "")}").`,
    );
  }
  const ok = runGit(["check-ref-format", "--branch", branch], os.tmpdir(), { allowFailure: true });
  if (ok === null) {
    throw new Error(`Invalid Git branch name "${branch}".`);
  }
}

export function getCacheRoot() {
  return process.env.GRAFT_CACHE_DIR || path.join(os.homedir(), ".cache", "graft");
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists under another user; ESRCH means definitely dead
    return err?.code === "EPERM";
  }
}

/**
 * Atomic cross-process directory lock so concurrent agents/terminals never corrupt
 * the shared Git cache (`~/.cache/graft/repos/<key>`).
 * Automatically reclaims dead-PID locks immediately instead of hanging until timeout.
 */
const activeProcessLocks = new Map();

export function withCacheLock(lockName, fn, { timeoutMs = 30_000, staleMs = 120_000 } = {}) {
  const locksDir = path.join(getCacheRoot(), "locks");
  fs.mkdirSync(locksDir, { recursive: true });
  const lockPath = path.join(locksDir, `${lockName}.lock`);
  const absLockPath = path.resolve(lockPath);
  const existingDepth = activeProcessLocks.get(absLockPath) ?? 0;
  if (existingDepth > 0) {
    activeProcessLocks.set(absLockPath, existingDepth + 1);
    try {
      return fn();
    } finally {
      activeProcessLocks.set(absLockPath, existingDepth);
    }
  }

  const pidPath = path.join(lockPath, "pid");
  const ownerToken = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2, 10)}`;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(pidPath, `${ownerToken}\n`, "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        let deadOwner = false;
        if (ageMs > 100 && fs.existsSync(pidPath)) {
          const rawOwner = fs.readFileSync(pidPath, "utf8").trim();
          const rawPid = Number(rawOwner.split(":")[0]);
          if (Number.isInteger(rawPid) && rawPid > 0 && !isPidAlive(rawPid)) {
            deadOwner = true;
          }
        }
        if (deadOwner || ageMs > staleMs) {
          // Serialize stale/dead-lock reclamation via an atomic reclaim guard so a slow waiter
          // that read the old dead PID can NEVER rename/delete a freshly acquired live lock!
          const reclaimLock = `${lockPath}.reclaim`;
          let gotReclaim = false;
          try {
            fs.mkdirSync(reclaimLock);
            gotReclaim = true;
          } catch (reclaimErr) {
            // Reclaim stale reclaimLock only if abandoned for >5s
            try {
              const rStat = fs.statSync(reclaimLock);
              if (Date.now() - rStat.mtimeMs > 5000) {
                fs.rmSync(reclaimLock, { recursive: true, force: true });
              }
            } catch {}
          }
          if (gotReclaim) {
            try {
              // Re-verify lockPath is STILL dead/stale while holding the reclaim lock!
              const curStat = fs.statSync(lockPath);
              const curAge = Date.now() - curStat.mtimeMs;
              let stillDead = false;
              if (curAge > 100 && fs.existsSync(pidPath)) {
                const curOwner = fs.readFileSync(pidPath, "utf8").trim();
                const curPid = Number(curOwner.split(":")[0]);
                if (Number.isInteger(curPid) && curPid > 0 && !isPidAlive(curPid)) {
                  stillDead = true;
                }
              }
              if (stillDead || curAge > staleMs) {
                const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
                fs.renameSync(lockPath, stalePath);
                fs.rmSync(stalePath, { recursive: true, force: true });
              }
            } catch {
              // Lock already released or vanished
            } finally {
              try {
                fs.rmSync(reclaimLock, { recursive: true, force: true });
              } catch {}
            }
            continue;
          }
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

  activeProcessLocks.set(absLockPath, 1);
  try {
    return fn();
  } finally {
    activeProcessLocks.delete(absLockPath);
    try {
      // Only remove lockPath if our exact ownerToken still owns it
      if (fs.existsSync(pidPath) && fs.readFileSync(pidPath, "utf8").trim() === ownerToken) {
        const releasePath = `${lockPath}.rel-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
        try {
          fs.renameSync(lockPath, releasePath);
          fs.rmSync(releasePath, { recursive: true, force: true });
        } catch {
          fs.rmSync(lockPath, { recursive: true, force: true });
        }
      }
    } catch {
      // ignore unlock cleanup failures
    }
  }
}

/**
 * Acquires a deterministic, sorted set of cache locks (deadlock-free) around `fn`.
 */
export function withCacheLocks(lockNames, fn) {
  const unique = [...new Set((lockNames ?? []).filter(Boolean))].sort();
  if (unique.length === 0) return fn();
  const runAt = (idx) => {
    if (idx >= unique.length) return fn();
    return withCacheLock(unique[idx], () => runAt(idx + 1));
  };
  return runAt(0);
}

/**
 * Computes the shared cache lock key for a mount if it resolves to the remote cache (or null for local checkouts).
 */
export function getSourceCacheLockKey(cwd, mount, { mountName = "", localOverride = null } = {}) {
  const localHit = resolveLocalLink(cwd, mountName, mount, { localOverride });
  if (localHit) return null;
  const repoSpec = mount?.repo;
  if (!repoSpec || typeof repoSpec !== "string") return null;
  if (isLocalRepoPath(repoSpec)) {
    return null;
  }
  const ref = mount.ref || "main";
  const key = createHash("sha1").update(`${normalizeRepoKey(repoSpec)}#${ref}`).digest("hex").slice(0, 12);
  return `repo-${key}`;
}

/**
 * Expands a repo specifier into ordered clone URL candidates supporting HTTPS <-> SSH fallback.
 */
export function expandRepoCandidates(repoSpec) {
  if (!repoSpec || typeof repoSpec !== "string") return [];
  assertSafeRepoSpec(repoSpec);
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
  assertSafeGitRef(ref);
  let lastErr = null;
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };

  for (const url of candidates) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    try {
      if (isCommitSha(ref) || ref.startsWith("refs/")) {
        fs.mkdirSync(cacheDir, { recursive: true });
        runGit(["init"], cacheDir, { env: gitEnv });
        runGit(["remote", "add", "origin", "--", url], cacheDir, { env: gitEnv });
        const depth = isCommitSha(ref) ? "1" : "20";
        const fetchedRef = runGit(["fetch", "--depth", depth, "origin", "--", ref], cacheDir, {
          allowFailure: true,
          env: gitEnv,
        });
        if (fetchedRef !== null) {
          runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir, { env: gitEnv });
        } else {
          // Older Git servers or bare local repos without allowReachableSHA1InWant: fetch full repo
          runGit(["fetch", "origin"], cacheDir, { env: gitEnv });
          const target = resolveRefCommit(cacheDir, ref) || resolveRefCommit(cacheDir, `origin/${ref.replace(/^refs\/heads\//, "")}`);
          if (!target) {
            throw new Error(`Ref "${ref}" not found in "${url}".`);
          }
          runGit(["checkout", "--force", target], cacheDir, { env: gitEnv });
        }
      } else {
        const cloned = runGit(["clone", "--depth", "20", "--branch", ref, "--", url, cacheDir], os.tmpdir(), {
          allowFailure: true,
          env: gitEnv,
        });
        if (cloned === null) {
          fs.rmSync(cacheDir, { recursive: true, force: true });
          runGit(["clone", "--", url, cacheDir], os.tmpdir(), { env: gitEnv });
          const checked = runGit(["checkout", "--force", ref], cacheDir, { allowFailure: true, env: gitEnv });
          if (checked === null) {
            const actualDefault = getCurrentBranch(cacheDir);
            throw new Error(
              `Ref "${ref}" not found in "${url}"${actualDefault && actualDefault !== "HEAD" ? ` (default branch is "${actualDefault}"). Pass --ref ${actualDefault}` : ""}.`,
            );
          }
        }
        // Detach HEAD in cacheDir so `withTempWorktree(..., { branch: ref })` never fails with
        // "cannot force update the branch '<ref>' used by worktree" on a fresh cache!
        runGit(["checkout", "--detach", "HEAD"], cacheDir, { allowFailure: true, env: gitEnv });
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
  assertSafeGitRef(ref);
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  if (isCommitSha(ref)) {
    const ok = resolveRefCommit(cacheDir, ref);
    if (!ok) {
      const fetched = runGit(["fetch", "--depth", "1", "origin", "--", ref], cacheDir, {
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

  if (ref.startsWith("refs/")) {
    const fetchedExact = runGit(["fetch", "origin", "--depth", "20", "--", ref], cacheDir, {
      allowFailure: true,
      env: gitEnv,
    });
    if (fetchedExact === null) {
      throw new Error(`Ref "${ref}" not found in upstream repository.`);
    }
    runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir, { env: gitEnv });
    return;
  }

  // Prefer branch (`refs/heads/<ref>`) over tag (`refs/tags/<ref>`) for consistent ambiguous-ref resolution
  const fetchedBranch = runGit(["fetch", "origin", "--depth", "20", "--", `refs/heads/${ref}`], cacheDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (fetchedBranch !== null) {
    runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir, { env: gitEnv });
    return;
  }

  const fetchedTag = runGit(["fetch", "origin", "--depth", "20", "--", `refs/tags/${ref}`], cacheDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (fetchedTag !== null) {
    runGit(["checkout", "--force", "FETCH_HEAD"], cacheDir, { env: gitEnv });
    return;
  }

  const fetched = runGit(["fetch", "origin", "--depth", "20", "--", ref], cacheDir, {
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
  assertSafeGitCommit(commit);
  if (resolveRefCommit(repoDir, commit)) return true;
  if (!hasRemote(repoDir, "origin")) return false;

  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const targeted = runGit(["fetch", "--depth", "1", "origin", "--", commit], repoDir, {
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
 * Per-consumer-repo lock so concurrent `graft pull`/`push`/`add`/`remove` calls on different mounts
 * in the same repository never clobber each other's `graft.json` updates.
 */
export function withRepoLock(cwd, fn) {
  let realCwd = path.resolve(cwd);
  try {
    realCwd = fs.realpathSync(realCwd);
  } catch {
    // directory may not exist yet
  }
  const key = createHash("sha1").update(realCwd).digest("hex").slice(0, 12);
  return withCacheLock(`workspace-${key}`, fn);
}

/**
 * Runs `fn(worktreeDir)` inside an isolated ephemeral Git worktree and always cleans it up.
 * Never mutates the main checkout's active branch or dirty files.
 */
export function withTempWorktree(repoDir, { ref = "HEAD", branch = null }, fn) {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-wt-"));
  const wtDir = path.join(outerDir, "wt");
  const args = branch
    ? ["worktree", "add", "--force", "--no-track", "-B", branch, wtDir, ref]
    : ["worktree", "add", "--force", "--detach", wtDir, ref];
  try {
    runGit(args, repoDir);
    return fn(wtDir);
  } finally {
    runGit(["worktree", "remove", "--force", wtDir], repoDir, { allowFailure: true });
    fs.rmSync(outerDir, { recursive: true, force: true });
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

  // Direct local paths and `file://` URLs inside committed `mount.repo` are blocked by default
  // (same trust boundary as `mount.local` so untrusted manifests cannot read/write arbitrary local repos).
  if (isFileRepoUrl(repoSpec) && process.env.GRAFT_ALLOW_MANIFEST_LOCAL !== "1" && process.env.GRAFT_ALLOW_FILE_REMOTE !== "1") {
    throw new Error(
      `Unsafe manifest "repo" file:// URL ("${repoSpec}") in graft.json for mount "${mountName}". Committed manifests cannot point to arbitrary local Git repositories; use \`graft link ${mountName || "repo"} <path>\` or .graft.local.json (or set GRAFT_ALLOW_FILE_REMOTE=1 / GRAFT_ALLOW_MANIFEST_LOCAL=1 if you explicitly trust this manifest).`,
    );
  }

  if (isLocalRepoPath(repoSpec)) {
    if (process.env.GRAFT_ALLOW_MANIFEST_LOCAL !== "1") {
      throw new Error(
        `Unsafe manifest "repo" local path ("${repoSpec}") in graft.json for mount "${mountName}". Committed manifests cannot point to arbitrary local directories; use \`graft link ${mountName || "repo"} <path>\` or .graft.local.json (or set GRAFT_ALLOW_MANIFEST_LOCAL=1 if you explicitly trust this manifest).`,
      );
    }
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
          `Upstream "${repoSpec}" at ref "${ref}" is not cached locally yet. Pass --fetch (or run \`graft pull\`) to fetch it, or link a local checkout with \`graft link ${mountName || repoSpec} <path>\`.`,
        );
      }
      cloneRefIntoCache(candidates, ref, cacheDir);
    } else if (fetchRemote) {
      fetchRefInCache(cacheDir, ref);
    }
  });

  return { dir: cacheDir, isLocalCheckout: false, resolvedVia: "remote-cache" };
}

function usesCrlf(text) {
  const crlf = text.indexOf("\r\n");
  if (crlf === -1) return false;
  const lf = text.indexOf("\n");
  return crlf < lf;
}

/**
 * Runs a real 3-way merge using `git merge-file -p` between base, local (ours), and upstream (theirs).
 * Normalizes EOLs cleanly for Git and restores CRLF when the local/upstream file uses CRLF.
 */
export function threeWayMerge(baseText, oursText, theirsText, labels = {}) {
  const preferCrlf = usesCrlf(oursText) || (!oursText.includes("\n") && usesCrlf(theirsText));
  const restoreEol = (s) => (preferCrlf ? s.replace(/\r?\n/g, "\r\n") : s);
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
        { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] },
      );
      return { content: restoreEol(merged), conflict: false };
    } catch (err) {
      if (typeof err?.status === "number" && err.status >= 1 && err.status <= 127 && err.stdout !== undefined) {
        return { content: restoreEol(String(err.stdout)), conflict: true };
      }
      throw err;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
