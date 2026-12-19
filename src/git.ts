import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertSafeSubpath, isFileRepoUrl, isLocalRepoPath, matchesPatterns, normalizePosixRel } from "./files.js";
import { normalizeRepoKey, parseGitRemoteUrl, resolveLocalLink, stripUrlCredentials } from "./links.js";
import type { CacheLockInfo, GitTreeSnapshot, GraftMountConfig, ResolvedSourceRepo } from "./types.js";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

interface RepoSessionMeta {
  isGit?: boolean;
  isBare?: boolean;
  isPromisor?: boolean;
  headCommit?: string | null;
  currentBranch?: string | null;
  refCommits: Map<string, string | null>;
  ancestors: Map<string, boolean>;
}

interface GraftSession {
  fetchedKeys: Set<string>;
  repoMeta: Map<string, RepoSessionMeta>;
  treeListings: Map<string, LsTreeEntry[]>;
}

let activeGraftSession: GraftSession | null = null;

function sessionRepoKey(repoDir: string): string {
  return path.resolve(repoDir);
}

function getRepoSessionMeta(repoDir: string): RepoSessionMeta | null {
  if (!activeGraftSession) return null;
  const key = sessionRepoKey(repoDir);
  let meta = activeGraftSession.repoMeta.get(key);
  if (!meta) {
    meta = {
      refCommits: new Map<string, string | null>(),
      ancestors: new Map<string, boolean>(),
    };
    activeGraftSession.repoMeta.set(key, meta);
  }
  return meta;
}

/**
 * Runs `fn` inside a re-entrant per-invocation session that deduplicates remote fetches
 * and caches immutable/read-only Git metadata across multi-mount operations (`check`, `doctor`,
 * `pull`, `reconcile`). Any ref-mutating operation automatically invalidates its repo entry.
 */
export function withGraftSession<T>(fn: () => T): T {
  if (activeGraftSession) {
    return fn();
  }
  activeGraftSession = {
    fetchedKeys: new Set<string>(),
    repoMeta: new Map<string, RepoSessionMeta>(),
    treeListings: new Map<string, LsTreeEntry[]>(),
  };
  try {
    return fn();
  } finally {
    activeGraftSession = null;
  }
}

/**
 * Clears cached mutable ref metadata for `repoDir` in the active session (if any).
 * Immutable content-addressed tree listings (`treeOid`) remain valid.
 */
export function invalidateGraftSessionRepo(repoDir: string): void {
  if (!activeGraftSession || !repoDir) return;
  activeGraftSession.repoMeta.delete(sessionRepoKey(repoDir));
}

interface ExecErrorLike {
  stderr?: Buffer | string;
  stdout?: Buffer | string;
  status?: number;
  code?: string;
}

export interface RunGitOptions {
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RunGitBufferOptions {
  input?: Buffer | string;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "rev-parse",
  "ls-tree",
  "cat-file",
  "merge-base",
  "status",
  "config",
  "remote",
  "show",
  "log",
  "diff",
  "diff-tree",
  "check-ignore",
  "rev-list",
  "ls-remote",
  "symbolic-ref",
  "--version",
]);

function extractGitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree") {
      i += 1;
      continue;
    }
    if (a === "--literal-pathspecs" || a === "--no-pager" || a === "--bare") {
      continue;
    }
    return a;
  }
  return null;
}

export function runGit(args: string[], cwd: string, opts?: { allowFailure?: false; env?: NodeJS.ProcessEnv }): string;
export function runGit(args: string[], cwd: string, opts: { allowFailure: true; env?: NodeJS.ProcessEnv }): string | null;
export function runGit(args: string[], cwd: string, opts: RunGitOptions): string | null;
export function runGit(
  args: string[],
  cwd: string,
  { allowFailure = false, env = undefined }: RunGitOptions = {},
): string | null {
  const subcmd = activeGraftSession ? extractGitSubcommand(args) : null;
  const mutatesRepo = Boolean(subcmd && !READ_ONLY_GIT_SUBCOMMANDS.has(subcmd));
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : process.env,
    }).trim();
    if (mutatesRepo) invalidateGraftSessionRepo(cwd);
    return out;
  } catch (err) {
    if (mutatesRepo) invalidateGraftSessionRepo(cwd);
    if (allowFailure) return null;
    const e = err as ExecErrorLike;
    const stderr = e?.stderr ? String(e.stderr).trim() : String(err);
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr}`);
  }
}

export function runGitBuffer(
  args: string[],
  cwd: string,
  opts: { input?: Buffer | string; allowFailure: false; env?: NodeJS.ProcessEnv },
): Buffer;
export function runGitBuffer(args: string[], cwd: string, opts?: RunGitBufferOptions): Buffer | null;
export function runGitBuffer(
  args: string[],
  cwd: string,
  { input = undefined, allowFailure = true, env = undefined }: RunGitBufferOptions = {},
): Buffer | null {
  try {
    return execFileSync("git", args, {
      cwd,
      input,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(env || {}) },
    });
  } catch (err) {
    if (allowFailure) return null;
    const e = err as ExecErrorLike;
    const stderr = e?.stderr ? String(e.stderr).trim() : String(err);
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr}`);
  }
}

export function isPartialClone(repoDir: string): boolean {
  if (!repoDir || !fs.existsSync(repoDir)) return false;
  const meta = getRepoSessionMeta(repoDir);
  if (meta && meta.isPromisor !== undefined) return meta.isPromisor;
  const val = runGit(["config", "--bool", "remote.origin.promisor"], repoDir, { allowFailure: true }) === "true";
  if (meta) meta.isPromisor = val;
  return val;
}

export function getGitVersion(): string | null {
  return runGit(["--version"], os.tmpdir(), { allowFailure: true });
}

export function getHeadCommit(repoDir: string): string | null {
  const meta = getRepoSessionMeta(repoDir);
  if (meta && meta.headCommit !== undefined) return meta.headCommit;
  const val = runGit(["rev-parse", "HEAD"], repoDir, { allowFailure: true });
  if (meta) meta.headCommit = val;
  return val;
}

export function getCurrentBranch(repoDir: string): string | null {
  const meta = getRepoSessionMeta(repoDir);
  if (meta && meta.currentBranch !== undefined) return meta.currentBranch;
  const val = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoDir, { allowFailure: true });
  if (meta) meta.currentBranch = val;
  return val;
}

export function hasRemote(repoDir: string, remoteName = "origin"): boolean {
  return Boolean(runGit(["remote", "get-url", remoteName], repoDir, { allowFailure: true }));
}

export function getRemoteUrl(repoDir: string, remoteName = "origin"): string | null {
  return runGit(["remote", "get-url", remoteName], repoDir, { allowFailure: true });
}

export function detectRepoSlug(repoDir: string): string | null {
  const url = getRemoteUrl(repoDir, "origin");
  if (!url) return null;
  const parsed = parseGitRemoteUrl(url);
  if (parsed && !parsed.port) {
    const { host } = parsed;
    if (
      host === "github.com" ||
      host === "gitlab.com" ||
      host === "bitbucket.org" ||
      host === "codeberg.org" ||
      host === "git.sr.ht" ||
      host === "dev.azure.com" ||
      host === "ssh.dev.azure.com" ||
      host.endsWith(".visualstudio.com")
    ) {
      return normalizeRepoKey(url);
    }
  }
  if (parsed) {
    return stripUrlCredentials(url);
  }
  return normalizeRepoKey(url);
}

/**
 * Resolves Git author/committer env vars for committing in `targetRepoDir`.
 * If `targetRepoDir` (e.g. a remote cache clone) has no configured `user.name`/`user.email`,
 * inherits them from `fallbackCwd` (the consumer repo) so per-repo identities and CI runners just work.
 */
export function resolveCommitAuthorEnv(
  targetRepoDir: string,
  fallbackCwd?: string,
): Record<string, string> | undefined {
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
export function detectDefaultBranch({
  localDir = null,
  repoSpec = null,
}: { localDir?: string | null; repoSpec?: string | null } = {}): string {
  if (localDir) {
    if (!isGitRepo(localDir)) return "main";
    const cur = getCurrentBranch(localDir);
    if (cur && cur !== "HEAD") return cur;
    const sym = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], localDir, { allowFailure: true });
    if (sym && sym.includes("/")) return sym.split("/").slice(1).join("/");
    if (isBareGitRepo(localDir) && hasRemote(localDir, "origin")) {
      const out = runGit(["ls-remote", "--symref", "origin", "HEAD"], localDir, {
        allowFailure: true,
        env: { GIT_TERMINAL_PROMPT: "0" },
      });
      if (out) {
        const match = out.match(/ref:\s+refs\/heads\/([^\s\t]+)\s+HEAD/);
        if (match) return match[1];
      }
    }
    if (resolveRefCommit(localDir, "main") || resolveRefCommit(localDir, "refs/remotes/origin/main")) return "main";
    if (resolveRefCommit(localDir, "master") || resolveRefCommit(localDir, "refs/remotes/origin/master")) return "master";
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
export function fetchRemoteBranchIfExists(repoDir: string, branch: string): string | null {
  if (!branch || !hasRemote(repoDir, "origin")) return null;
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const filterArgs = isPartialClone(repoDir) ? ["--filter=blob:none"] : [];
  const ok = runGit(["fetch", ...filterArgs, "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], repoDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (ok === null) return null;
  return resolveRefCommit(repoDir, `origin/${branch}`) ? `origin/${branch}` : null;
}

export function resolveRefCommit(repoDir: string, ref: string | null | undefined): string | null {
  if (!ref) return null;
  if (typeof ref !== "string" || ref.startsWith("-")) return null;
  const meta = getRepoSessionMeta(repoDir);
  if (meta && meta.refCommits.has(ref)) {
    return meta.refCommits.get(ref) ?? null;
  }
  let resolved: string | null;
  if (ref.startsWith("refs/") || isCommitSha(ref)) {
    resolved = runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoDir, { allowFailure: true });
  } else {
    // Consistent branch-before-tag precedence across local checkouts, clones, and fetches
    resolved =
      runGit(["rev-parse", "--verify", `refs/heads/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
      runGit(["rev-parse", "--verify", `refs/remotes/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
      runGit(["rev-parse", "--verify", `refs/tags/${ref}^{commit}`], repoDir, { allowFailure: true }) ||
      runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoDir, { allowFailure: true });
  }
  if (meta) meta.refCommits.set(ref, resolved);
  return resolved;
}

export function isAncestorCommit(
  repoDir: string,
  ancestor: string | null | undefined,
  descendant: string | null | undefined,
): boolean {
  if (!ancestor || !descendant || ancestor === descendant) return false;
  const meta = getRepoSessionMeta(repoDir);
  const pairKey = `${ancestor}..${descendant}`;
  if (meta && meta.ancestors.has(pairKey)) {
    return meta.ancestors.get(pairKey) ?? false;
  }
  const val = runGit(["merge-base", "--is-ancestor", ancestor, descendant], repoDir, { allowFailure: true }) !== null;
  if (meta) meta.ancestors.set(pairKey, val);
  return val;
}

export function getFileAtCommit(
  repoDir: string,
  commit: string | null | undefined,
  repoRelPath: string,
): Buffer | null {
  if (!commit) return null;
  assertSafeGitCommit(commit);
  if (commit === "local") return null;
  const norm = repoRelPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return runGitBuffer(["show", `${commit}:${norm}`], repoDir);
}

export function isGitRepo(dir: string | null | undefined): boolean {
  if (!dir || !fs.existsSync(dir)) return false;
  const meta = getRepoSessionMeta(dir);
  if (meta && meta.isGit !== undefined) return meta.isGit;
  const val = Boolean(runGit(["rev-parse", "--git-dir"], dir, { allowFailure: true }));
  if (meta) meta.isGit = val;
  return val;
}

export function isBareGitRepo(dir: string | null | undefined): boolean {
  if (!dir || !fs.existsSync(dir)) return false;
  const meta = getRepoSessionMeta(dir);
  if (meta && meta.isBare !== undefined) return meta.isBare;
  const val = runGit(["rev-parse", "--is-bare-repository"], dir, { allowFailure: true }) === "true";
  if (meta) meta.isBare = val;
  return val;
}

export function getRepoDirtyFiles(repoDir: string, subPath?: string): string[] {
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
export function findIgnoredRepoPaths(repoDir: string, repoPaths: string[]): string[] {
  const unique = [...new Set(repoPaths.filter(Boolean))];
  if (unique.length === 0) return [];
  const ignored: string[] = [];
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

export function isCommitSha(ref: unknown): boolean {
  return typeof ref === "string" && /^[0-9a-f]{40}$/i.test(ref.trim());
}

/**
 * Validates that a commit value from `graft.json` is either `"local"` or a 40-char hex SHA
 * (blocks Git option injection such as `--upload-pack=...`).
 */
export function assertSafeGitCommit(commit: unknown): void {
  if (commit === null || commit === undefined) return;
  if (typeof commit !== "string" || (commit !== "local" && !/^[0-9a-f]{7,40}$/i.test(commit))) {
    throw new Error(`Unsafe Git commit "${String(commit)}": must be a hexadecimal commit SHA or "local".`);
  }
}

/**
 * Validates that a Git ref (branch, tag, SHA, or `refs/...`) cannot inject CLI options into Git.
 */
export function assertSafeGitRef(ref: unknown): asserts ref is string {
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
export function assertSafeRepoSpec(repoSpec: unknown): asserts repoSpec is string {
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
  if (/^[^:/]*@-/i.test(s)) {
    throw new Error(`Unsafe SSH hostname in "${repoSpec}": hostname must not start with "-".`);
  }
}

/**
 * Validates a Git branch name up front so leading `-` (option injection) or malformed refs
 * produce a clear error instead of raw `git branch` usage text.
 */
export function assertValidBranchName(branch: unknown): asserts branch is string {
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

export function getCacheRoot(): string {
  return process.env.GRAFT_CACHE_DIR || path.join(os.homedir(), ".cache", "graft");
}

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists under another user; ESRCH means definitely dead
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Inspects a cache lock directory without mutating it.
 * Never marks a lock stale while its owner PID is still alive.
 */
export function inspectLockPath(lockPath: string, { staleMs = 120_000 }: { staleMs?: number } = {}): CacheLockInfo | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return null;
  }
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  const pidPath = path.join(lockPath, "pid");
  let pid: number | null = null;
  let alive = false;
  try {
    if (fs.existsSync(pidPath)) {
      const raw = fs.readFileSync(pidPath, "utf8").trim();
      const parsed = Number(raw.split(":")[0]);
      if (Number.isInteger(parsed) && parsed > 0) {
        pid = parsed;
        alive = isPidAlive(parsed);
      }
    }
  } catch {
    // ignore read race
  }
  const stale =
    (pid !== null && !alive && ageMs > 100) ||
    (pid === null && ageMs > 5_000) ||
    (!alive && ageMs > staleMs);
  return {
    name: path.basename(lockPath),
    path: lockPath,
    pid,
    alive,
    ageMs,
    stale,
  };
}

/**
 * Atomically reclaims a dead/stale lock directory using the same `.reclaim` guard
 * and rename-before-delete protocol as `withCacheLock`, preventing TOCTOU deletion of live locks.
 */
export function reclaimStaleLock(lockPath: string, { staleMs = 120_000 }: { staleMs?: number } = {}): boolean {
  const initial = inspectLockPath(lockPath, { staleMs });
  if (!initial || !initial.stale) return false;

  const reclaimLock = `${lockPath}.reclaim`;
  let gotReclaim = false;
  try {
    fs.mkdirSync(reclaimLock);
    gotReclaim = true;
  } catch {
    try {
      const rStat = fs.statSync(reclaimLock);
      if (Date.now() - rStat.mtimeMs > 5_000) {
        fs.rmSync(reclaimLock, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
  if (!gotReclaim) return false;

  try {
    const current = inspectLockPath(lockPath, { staleMs });
    if (!current || !current.stale) return false;
    const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.renameSync(lockPath, stalePath);
    try {
      fs.rmSync(stalePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // leave renamed temp for later cleanup on Windows handle contention
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(reclaimLock, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Atomic cross-process directory lock so concurrent agents/terminals never corrupt
 * the shared Git cache (`~/.cache/graft/repos/<key>`).
 * Automatically reclaims dead-PID locks immediately instead of hanging until timeout.
 */
const activeProcessLocks = new Map<string, number>();

export function withCacheLock<T>(
  lockName: string,
  fn: () => T,
  { timeoutMs = 30_000, staleMs = 120_000 }: { timeoutMs?: number; staleMs?: number } = {},
): T {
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
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      try {
        if (reclaimStaleLock(lockPath, { staleMs })) {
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
export function withCacheLocks<T>(lockNames: Array<string | null | undefined>, fn: () => T): T {
  const unique = [...new Set((lockNames ?? []).filter((x): x is string => Boolean(x)))].sort();
  if (unique.length === 0) return fn();
  const runAt = (idx: number): T => {
    if (idx >= unique.length) return fn();
    return withCacheLock(unique[idx], () => runAt(idx + 1));
  };
  return runAt(0);
}

/**
 * Computes the shared cache lock key for a mount if it resolves to the remote cache (or null for local checkouts).
 */
export function getSourceCacheLockKey(
  cwd: string,
  mount: Partial<GraftMountConfig>,
  { mountName = "", localOverride = null }: { mountName?: string; localOverride?: string | null } = {},
): string | null {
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

const SCP_SSH_SPEC_RE = /^[a-zA-Z0-9._-]+@[^:/\s]+:.+/;

/**
 * Expands a repo specifier into ordered clone URL candidates supporting HTTPS <-> SSH fallback
 * across GitHub, GitLab, Bitbucket, Codeberg, SourceHut, Azure DevOps, AWS CodeCommit, and any self-hosted Git URL.
 */
export function expandRepoCandidates(repoSpec: string): string[] {
  if (!repoSpec || typeof repoSpec !== "string") return [];
  assertSafeRepoSpec(repoSpec);
  const s = repoSpec.trim();
  if (s.includes("://") || SCP_SSH_SPEC_RE.test(s)) return [s];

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
  if (s.startsWith("codeberg:")) {
    const slug = s.slice("codeberg:".length).replace(/\.git$/i, "");
    const httpsUrl = `https://codeberg.org/${slug}.git`;
    const sshUrl = `git@codeberg.org:${slug}.git`;
    return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
  }
  if (s.startsWith("srht:") || s.startsWith("sourcehut:")) {
    const slug = (s.startsWith("srht:") ? s.slice("srht:".length) : s.slice("sourcehut:".length)).replace(/\.git$/i, "");
    const httpsUrl = `https://git.sr.ht/${slug}`;
    const sshUrl = `git@git.sr.ht:${slug}`;
    return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
  }
  if (s.startsWith("azure:")) {
    const slug = s.slice("azure:".length).replace(/\.git$/i, "");
    const parts = slug.split("/").filter(Boolean);
    if (parts.length === 3) {
      const [org, proj, repo] = parts;
      const httpsUrl = `https://dev.azure.com/${org}/${proj}/_git/${repo}`;
      const sshUrl = `git@ssh.dev.azure.com:v3/${org}/${proj}/${repo}`;
      return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
    }
  }
  const slug = (s.startsWith("github:") ? s.slice("github:".length) : s).replace(/\.git$/i, "");
  const httpsUrl = `https://github.com/${slug}.git`;
  const sshUrl = `git@github.com:${slug}.git`;
  return preferSsh ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl];
}

export function formatPrUrl(remoteUrl: string | null | undefined, branch: string | null | undefined): string | null {
  if (!remoteUrl || !branch) return null;
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed) return null;
  const encBranch = encodeURIComponent(branch);
  const proto = parsed.scheme === "http" ? "http" : "https";
  const hostPort = `${parsed.host}${parsed.port ? `:${parsed.port}` : ""}`;
  const { host, path: repoPath } = parsed;

  // Azure DevOps (Cloud HTTPS, SSH v3, and legacy visualstudio.com)
  if (host === "dev.azure.com") {
    const m = repoPath.match(/^([^/]+)\/([^/]+)\/_git\/([^/]+)$/i);
    if (m) return `https://dev.azure.com/${m[1]}/${m[2]}/_git/${m[3]}/pullrequestcreate?sourceRef=${encBranch}`;
  }
  if (host === "ssh.dev.azure.com") {
    const m = repoPath.match(/^v3\/([^/]+)\/([^/]+)\/([^/]+)$/i);
    if (m) return `https://dev.azure.com/${m[1]}/${m[2]}/_git/${m[3]}/pullrequestcreate?sourceRef=${encBranch}`;
  }
  if (host.endsWith(".visualstudio.com")) {
    const org = host.slice(0, -".visualstudio.com".length);
    const m = repoPath.match(/^(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)$/i);
    if (org && m) return `https://dev.azure.com/${org}/${m[1]}/_git/${m[2]}/pullrequestcreate?sourceRef=${encBranch}`;
  }

  // GitHub & GitHub Enterprise
  if (host === "github.com" || host.includes("github")) {
    return `${proto}://${hostPort}/${repoPath}/pull/new/${encBranch}`;
  }

  // GitLab & self-hosted GitLab (including deeply nested subgroups)
  if (host === "gitlab.com" || host.includes("gitlab")) {
    return `${proto}://${hostPort}/${repoPath}/-/merge_requests/new?merge_request[source_branch]=${encBranch}`;
  }

  // Bitbucket Cloud & Bitbucket Server / Data Center
  if (host === "bitbucket.org") {
    return `https://bitbucket.org/${repoPath}/pull-requests/new?source=${encBranch}`;
  }
  if (host.includes("bitbucket")) {
    const scm = repoPath.match(/^scm\/([^/]+)\/([^/]+)$/i);
    if (scm) {
      return `${proto}://${hostPort}/projects/${scm[1]}/repos/${scm[2]}/pull-requests?create&sourceBranch=refs/heads/${encBranch}`;
    }
    return `${proto}://${hostPort}/${repoPath}/pull-requests/new?source=${encBranch}`;
  }

  // Codeberg, Gitea, and Forgejo (Cloud & self-hosted)
  if (host === "codeberg.org" || host.includes("gitea") || host.includes("forgejo")) {
    return `${proto}://${hostPort}/${repoPath}/compare/${encBranch}`;
  }

  return null;
}

function runGitWithStderr(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; stdout: string; stderr: string } {
  const subcmd = activeGraftSession ? extractGitSubcommand(args) : null;
  const mutatesRepo = Boolean(subcmd && !READ_ONLY_GIT_SUBCOMMANDS.has(subcmd));
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : process.env,
    }).trim();
    if (mutatesRepo) invalidateGraftSessionRepo(cwd);
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    if (mutatesRepo) invalidateGraftSessionRepo(cwd);
    const e = err as ExecErrorLike;
    return { ok: false, stdout: "", stderr: e?.stderr ? String(e.stderr).trim() : String(err) };
  }
}

function isFilterUnsupportedError(stderr: string): boolean {
  return /unknown option.*filter|filtering not recognized|filter.*not supported|invalid filter|promisor/i.test(stderr);
}

function isTransportOrAuthError(stderr: string): boolean {
  return /authentication failed|permission denied|could not read username|repository not found|could not resolve host|connection refused|unable to access|does not appear to be a git repository/i.test(
    stderr,
  );
}

function fetchWithOptionalBlobFilter(
  cacheDir: string,
  fetchArgs: string[],
  gitEnv: NodeJS.ProcessEnv,
  { useFilter = true, allowFallback = true }: { useFilter?: boolean; allowFallback?: boolean } = {},
): { ok: boolean; transportError: boolean; stderr: string } {
  if (useFilter) {
    const res = runGitWithStderr(["fetch", "--filter=blob:none", ...fetchArgs], cacheDir, gitEnv);
    if (res.ok) return { ok: true, transportError: false, stderr: "" };
    if (!allowFallback) {
      return { ok: false, transportError: isTransportOrAuthError(res.stderr), stderr: res.stderr };
    }
    if (isTransportOrAuthError(res.stderr)) {
      return { ok: false, transportError: true, stderr: res.stderr };
    }
    if (!isFilterUnsupportedError(res.stderr)) {
      return { ok: false, transportError: false, stderr: res.stderr };
    }
  }
  const plain = runGitWithStderr(["fetch", ...fetchArgs], cacheDir, gitEnv);
  return { ok: plain.ok, transportError: !plain.ok && isTransportOrAuthError(plain.stderr), stderr: plain.stderr };
}

function updateDetachedBareHead(cacheDir: string, targetRef: string, gitEnv: NodeJS.ProcessEnv): string {
  const commit = runGit(["rev-parse", "--verify", `${targetRef}^{commit}`], cacheDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (!commit) {
    throw new Error(`Resolved ref "${targetRef}" does not point to a valid Git commit.`);
  }
  runGit(["update-ref", "--no-deref", "HEAD", commit], cacheDir, { env: gitEnv });
  return commit;
}

function detectRemoteDefaultBranchFromOrigin(cacheDir: string, gitEnv: NodeJS.ProcessEnv): string | null {
  const out = runGit(["ls-remote", "--symref", "origin", "HEAD"], cacheDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (!out) return null;
  const match = out.match(/ref:\s+refs\/heads\/([^\s\t]+)\s+HEAD/);
  return match ? match[1] : null;
}

function cloneRefIntoCache(candidates: string[], ref: string, cacheDir: string): void {
  assertSafeGitRef(ref);
  let lastErr: unknown = null;
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  fs.mkdirSync(path.dirname(cacheDir), { recursive: true });

  for (const url of candidates) {
    // Stage into a sibling temp directory and atomically rename into `cacheDir` only after HEAD is valid,
    // so mid-clone crashes (SIGKILL / Ctrl-C / network drop) NEVER leave a half-initialized unborn cache!
    const stageDir = `${cacheDir}.init-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    try {
      runGit(["init", "--bare"], stageDir, { env: gitEnv });
      runGit(["remote", "add", "origin", "--", url], stageDir, { env: gitEnv });

      if (isCommitSha(ref) || ref.startsWith("refs/")) {
        const depth = isCommitSha(ref) ? "1" : "20";
        const fetchedRef = fetchWithOptionalBlobFilter(stageDir, ["--depth", depth, "origin", "--", ref], gitEnv);
        if (fetchedRef.ok) {
          updateDetachedBareHead(stageDir, "FETCH_HEAD", gitEnv);
        } else if (fetchedRef.transportError) {
          throw new Error(`git fetch failed for "${url}": ${fetchedRef.stderr}`);
        } else {
          // Older Git servers or bare local repos without allowReachableSHA1InWant: fetch full refs
          const fetchedAll = fetchWithOptionalBlobFilter(
            stageDir,
            ["origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"],
            gitEnv,
          );
          if (!fetchedAll.ok) {
            throw new Error(`git fetch failed for "${url}": ${fetchedAll.stderr}`);
          }
          const target =
            resolveRefCommit(stageDir, ref) ||
            resolveRefCommit(stageDir, `refs/remotes/origin/${ref.replace(/^refs\/heads\//, "")}`);
          if (!target) {
            throw new Error(`Ref "${ref}" not found in "${url}".`);
          }
          updateDetachedBareHead(stageDir, target, gitEnv);
        }
      } else {
        // Prefer branch (`refs/heads/<ref>`) over tag (`refs/tags/<ref>`) for consistent ambiguous-ref resolution
        const fetchedBranch = fetchWithOptionalBlobFilter(
          stageDir,
          ["--depth", "20", "origin", "--", `+refs/heads/${ref}:refs/remotes/origin/${ref}`],
          gitEnv,
        );
        if (fetchedBranch.ok) {
          updateDetachedBareHead(stageDir, `refs/remotes/origin/${ref}`, gitEnv);
        } else if (fetchedBranch.transportError) {
          throw new Error(`git fetch failed for "${url}": ${fetchedBranch.stderr}`);
        } else {
          const fetchedTag = fetchWithOptionalBlobFilter(
            stageDir,
            ["--depth", "20", "origin", "--", `+refs/tags/${ref}:refs/tags/${ref}`],
            gitEnv,
          );
          if (fetchedTag.ok) {
            updateDetachedBareHead(stageDir, `refs/tags/${ref}`, gitEnv);
          } else if (fetchedTag.transportError) {
            throw new Error(`git fetch failed for "${url}": ${fetchedTag.stderr}`);
          } else {
            const fetchedRaw = fetchWithOptionalBlobFilter(stageDir, ["--depth", "20", "origin", "--", ref], gitEnv);
            if (fetchedRaw.ok) {
              updateDetachedBareHead(stageDir, "FETCH_HEAD", gitEnv);
            } else {
              const actualDefault = detectRemoteDefaultBranchFromOrigin(stageDir, gitEnv);
              if (actualDefault) {
                throw new Error(
                  `Ref "${ref}" not found in "${url}" (default branch is "${actualDefault}"). Pass --ref ${actualDefault}.`,
                );
              }
              throw new Error(`Failed to fetch ref "${ref}" from "${url}": ${fetchedRaw.stderr || fetchedBranch.stderr}`);
            }
          }
        }
      }

      if (fs.existsSync(cacheDir)) {
        const oldBroken = `${cacheDir}.old-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
        try {
          fs.renameSync(cacheDir, oldBroken);
          try { fs.rmSync(oldBroken, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
        } catch {
          fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }
      fs.renameSync(stageDir, cacheDir);
      invalidateGraftSessionRepo(cacheDir);
      return;
    } catch (err) {
      lastErr = err;
      try { fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
    }
  }
  throw lastErr || new Error(`Failed to clone ${candidates.join(" or ")} at ref ${ref}`);
}

function fetchRefInCache(cacheDir: string, ref: string): void {
  assertSafeGitRef(ref);
  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const isBare = isBareGitRepo(cacheDir);
  const useFilter = isPartialClone(cacheDir);
  // Once a cache is already a partial clone, NEVER silently drop `--filter=blob:none` on retry!
  const fetchOpts = { useFilter, allowFallback: !useFilter };
  const applyTarget = (targetRef: string): void => {
    if (isBare) {
      updateDetachedBareHead(cacheDir, targetRef, gitEnv);
    } else {
      runGit(["checkout", "--force", targetRef], cacheDir, { env: gitEnv });
    }
    invalidateGraftSessionRepo(cacheDir);
  };

  if (isCommitSha(ref)) {
    const ok = resolveRefCommit(cacheDir, ref);
    if (!ok) {
      const fetched = fetchWithOptionalBlobFilter(cacheDir, ["--depth", "1", "origin", "--", ref], gitEnv, fetchOpts);
      if (!fetched.ok) {
        const fetchedAll = fetchWithOptionalBlobFilter(
          cacheDir,
          ["origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"],
          gitEnv,
          fetchOpts,
        );
        if (!fetchedAll.ok) {
          throw new Error(`Failed to fetch commit "${ref}" from upstream: ${fetchedAll.stderr}`);
        }
      }
    }
    applyTarget(ref);
    return;
  }

  if (ref.startsWith("refs/")) {
    const fetchedExact = fetchWithOptionalBlobFilter(cacheDir, ["origin", "--depth", "20", "--", ref], gitEnv, fetchOpts);
    if (!fetchedExact.ok) {
      throw new Error(`Ref "${ref}" not found in upstream repository.`);
    }
    applyTarget("FETCH_HEAD");
    return;
  }

  // Prefer branch (`refs/heads/<ref>`) over tag (`refs/tags/<ref>`) for consistent ambiguous-ref resolution
  const fetchedBranch = fetchWithOptionalBlobFilter(
    cacheDir,
    ["origin", "--depth", "20", "--", `+refs/heads/${ref}:refs/remotes/origin/${ref}`],
    gitEnv,
    fetchOpts,
  );
  if (fetchedBranch.ok) {
    applyTarget(`refs/remotes/origin/${ref}`);
    return;
  }
  if (fetchedBranch.transportError) {
    throw new Error(`Failed to fetch "${ref}" from upstream: ${fetchedBranch.stderr}`);
  }

  const fetchedTag = fetchWithOptionalBlobFilter(
    cacheDir,
    ["origin", "--depth", "20", "--", `+refs/tags/${ref}:refs/tags/${ref}`],
    gitEnv,
    fetchOpts,
  );
  if (fetchedTag.ok) {
    applyTarget(`refs/tags/${ref}`);
    return;
  }

  const fetched = fetchWithOptionalBlobFilter(cacheDir, ["origin", "--depth", "20", "--", ref], gitEnv, fetchOpts);
  if (!fetched.ok) {
    const fetchedAll = fetchWithOptionalBlobFilter(cacheDir, ["origin"], gitEnv, fetchOpts);
    if (!fetchedAll.ok) {
      throw new Error(`Failed to fetch "${ref}" from upstream: ${fetchedAll.stderr}`);
    }
    const target = resolveRefCommit(cacheDir, `origin/${ref}`) || resolveRefCommit(cacheDir, ref);
    if (!target) {
      throw new Error(`Ref "${ref}" not found in upstream repository.`);
    }
    applyTarget(target);
    return;
  }
  applyTarget("FETCH_HEAD");
}

/**
 * Ensures `commit` is available in `repoDir`'s Git object database so 3-way merge
 * always finds the true common ancestor even when a shallow cache is >20 commits behind.
 */
export function ensureCommitAvailable(repoDir: string, commit: string | null | undefined): boolean {
  if (!commit || commit === "local") return false;
  assertSafeGitCommit(commit);
  if (resolveRefCommit(repoDir, commit)) return true;
  if (!hasRemote(repoDir, "origin")) return false;

  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const filterArgs = isPartialClone(repoDir) ? ["--filter=blob:none"] : [];
  const targeted = runGit(["fetch", ...filterArgs, "--depth", "1", "origin", "--", commit], repoDir, {
    allowFailure: true,
    env: gitEnv,
  });
  if (targeted !== null && resolveRefCommit(repoDir, commit)) return true;

  const isShallow = runGit(["rev-parse", "--is-shallow-repository"], repoDir, { allowFailure: true }) === "true";
  if (isShallow) {
    runGit(["fetch", ...filterArgs, "--unshallow", "origin"], repoDir, { allowFailure: true, env: gitEnv });
  } else {
    runGit(["fetch", ...filterArgs, "origin"], repoDir, { allowFailure: true, env: gitEnv });
  }
  return Boolean(resolveRefCommit(repoDir, commit));
}

/**
 * Batch-prefetches any missing blobs on a `--filter=blob:none` partial clone in a single network
 * round-trip (zero network calls when all requested blobs are already present locally).
 */
export function prefetchMissingBlobs(repoDir: string, oids: string[]): void {
  if (!oids || oids.length === 0 || !isPartialClone(repoDir)) return;
  const unique = [...new Set(oids.filter(Boolean))];
  if (unique.length === 0) return;

  const revBuf = runGitBuffer(
    ["rev-list", "--objects", "--no-walk", "--missing=print", "--stdin"],
    repoDir,
    { input: Buffer.from(`${unique.join("\n")}\n`, "utf8"), allowFailure: true },
  );
  if (!revBuf) return;

  const missing: string[] = [];
  for (const line of revBuf.toString("utf8").split(/\r?\n/)) {
    if (line.startsWith("?")) {
      const oid = line.slice(1).trim().split(/\s+/)[0];
      if (oid) missing.push(oid);
    }
  }
  if (missing.length === 0) return;

  const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
  const CHUNK = 200;
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK);
    // Match Git's exact promisor-remote batch fetch invocation: `--filter=blob:none` +
    // `fetch.negotiationAlgorithm=noop` + `--stdin` allows fetching raw blob OIDs in a single
    // round-trip on GitHub/GitLab/Smart-HTTP v2 (plain `git fetch origin <blob-oid>` fails with
    // `fatal: bad revision` on real servers!).
    runGitBuffer(
      [
        "-c",
        "fetch.negotiationAlgorithm=noop",
        "fetch",
        "origin",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        "--filter=blob:none",
        "--stdin",
      ],
      repoDir,
      {
        input: Buffer.from(`${chunk.join("\n")}\n`, "utf8"),
        allowFailure: false,
        env: gitEnv,
      },
    );
  }
}

/**
 * Reads an arbitrary list of Git blob OIDs in byte-budgeted `git cat-file --batch` calls.
 * Preserves exact binary bytes, avoids `ENOBUFS` on mounts with large binary assets, and
 * handles partial clones with a single promisor prefetch.
 */
export function readGitBlobsBatch(
  repoDir: string,
  oids: string[],
  sizeByOid: Map<string, number> | null = null,
): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  const unique = [...new Set((oids ?? []).filter(Boolean))];
  if (unique.length === 0) return result;

  prefetchMissingBlobs(repoDir, unique);

  // Resolve local byte sizes via a single fast `cat-file --batch-check` when not pre-supplied,
  // preserving 32 MiB chunk budgeting WITHOUT ever passing `-l` to `ls-tree` (which defeats partial clones!).
  let effectiveSizes = sizeByOid;
  if ((!effectiveSizes || effectiveSizes.size === 0) && unique.length > 1) {
    const checkBuf = runGitBuffer(["cat-file", "--batch-check=%(objectname) %(objectsize)"], repoDir, {
      input: Buffer.from(`${unique.join("\n")}\n`, "utf8"),
      allowFailure: true,
    });
    if (checkBuf && checkBuf.length > 0) {
      effectiveSizes = new Map<string, number>();
      for (const line of checkBuf.toString("utf8").split(/\r?\n/)) {
        if (!line) continue;
        const sp = line.indexOf(" ");
        if (sp === -1) continue;
        const oid = line.slice(0, sp);
        const sz = Number(line.slice(sp + 1));
        if (oid && Number.isFinite(sz) && sz > 0) {
          effectiveSizes.set(oid, sz);
        }
      }
    }
  }

  // Partition into chunks capped at <=200 OIDs AND <=32 MiB estimated payload so stdout never hits GIT_MAX_BUFFER
  const MAX_CHUNK_ITEMS = 200;
  const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const oid of unique) {
    const est = (effectiveSizes?.get(oid) ?? 0) + 128;
    if (current.length > 0 && (current.length >= MAX_CHUNK_ITEMS || currentBytes + est > MAX_CHUNK_BYTES)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(oid);
    currentBytes += est;
  }
  if (current.length > 0) chunks.push(current);

  for (const chunk of chunks) {
    const out = runGitBuffer(["cat-file", "--batch"], repoDir, {
      input: Buffer.from(`${chunk.join("\n")}\n`, "utf8"),
      allowFailure: false,
    });
    let offset = 0;
    for (let j = 0; j < chunk.length; j++) {
      const nl = out.indexOf(0x0a, offset);
      if (nl === -1) {
        throw new Error(`Unexpected EOF from git cat-file --batch while reading ${chunk[j]}.`);
      }
      const header = out.subarray(offset, nl).toString("utf8");
      if (header.endsWith(" missing")) {
        throw new Error(`Missing Git blob object "${chunk[j]}" in ${repoDir}.`);
      }
      const parts = header.split(" ");
      const oid = parts[0];
      const size = Number(parts[2]);
      if (!Number.isFinite(size) || size < 0) {
        throw new Error(`Malformed git cat-file --batch header: "${header}".`);
      }
      const start = nl + 1;
      const end = start + size;
      if (end > out.length) {
        throw new Error(`Truncated git cat-file --batch stream for blob "${oid}" (expected ${size} bytes).`);
      }
      result.set(oid, Buffer.from(out.subarray(start, end)));
      offset = end + 1; // skip trailing LF
    }
  }
  return result;
}

interface LsTreeEntry {
  mode: string;
  type: string;
  oid: string;
  size: number;
  path: string;
}

function parseLsTreeEntries(buf: Buffer | null, { withSize = false }: { withSize?: boolean } = {}): LsTreeEntry[] {
  if (!buf || buf.length === 0) return [];
  const entries: LsTreeEntry[] = [];
  let start = 0;
  while (start < buf.length) {
    const nul = buf.indexOf(0, start);
    const end = nul === -1 ? buf.length : nul;
    if (end > start) {
      const rec = buf.subarray(start, end).toString("utf8");
      const tab = rec.indexOf("\t");
      if (tab !== -1) {
        const meta = rec.slice(0, tab).trim().split(/\s+/);
        const entryPath = rec.slice(tab + 1);
        if (meta.length >= 3) {
          const parsedSize = withSize && meta.length >= 4 && meta[3] !== "-" ? Number(meta[3]) : 0;
          entries.push({
            mode: meta[0],
            type: meta[1],
            oid: meta[2],
            size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
            path: entryPath,
          });
        }
      }
    }
    if (nul === -1) break;
    start = nul + 1;
  }
  return entries;
}

function listTreeObjectEntries(repoDir: string, treeish: string): LsTreeEntry[] {
  const cacheKey = activeGraftSession ? `${sessionRepoKey(repoDir)}:${treeish}` : null;
  if (cacheKey && activeGraftSession!.treeListings.has(cacheKey)) {
    return activeGraftSession!.treeListings.get(cacheKey)!;
  }
  const raw = runGitBuffer(["ls-tree", "-z", treeish], repoDir, { allowFailure: true });
  const entries = parseLsTreeEntries(raw);
  if (cacheKey && activeGraftSession) {
    activeGraftSession.treeListings.set(cacheKey, entries);
  }
  return entries;
}

/**
 * Validates that no path segment of `subPath` inside Git commit `commit` is a symbolic link (`120000`).
 * Returns the final entry (`{ mode, type, oid, path }`) if `subPath` exists in `commit`, or `null`.
 * Walks tree objects directly by OID so shared parent directories are cached across mounts and
 * special characters like `[id]` never collide with Git pathspec glob syntax.
 */
export function inspectGitTreePath(
  repoDir: string,
  commit: string,
  subPath: string,
  label = "mount.from",
): LsTreeEntry | null {
  const clean = normalizePosixRel(subPath);
  if (clean === ".") {
    const treeOid = runGit(["rev-parse", "--verify", `${commit}^{tree}`], repoDir, { allowFailure: true });
    return treeOid ? { mode: "040000", type: "tree", oid: treeOid, size: 0, path: "." } : null;
  }
  const segs = clean.split("/").filter(Boolean);
  let currentTree = commit;
  let prefix = "";
  let lastEntry: LsTreeEntry | null = null;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    prefix = prefix ? `${prefix}/${seg}` : seg;
    const entries = listTreeObjectEntries(repoDir, currentTree);
    const hit = entries.find((e) => e.path === seg) || null;
    if (!hit) return null;
    if (hit.mode === "120000") {
      throw new Error(
        `Unsafe ${label}: "${prefix}" is a symbolic link. Symlinks inside grafted paths are not allowed.`,
      );
    }
    lastEntry = { ...hit, path: prefix };
    if (i < segs.length - 1) {
      if (hit.type !== "tree") return null;
      currentTree = hit.oid;
    }
  }
  return lastEntry;
}

/**
 * Reads a mount's source tree directly from a Git commit object without creating any worktree on disk.
 * Runs in milliseconds even on multi-gigabyte monorepos and supports `--filter=blob:none` partial clones.
 */
export function readGitTreeSnapshot(
  repoDir: string,
  ref: string,
  mountFrom: string,
  {
    include,
    exclude,
    preload = "filtered",
  }: { include?: string[]; exclude?: string[]; preload?: "filtered" | "none" } = {},
): GitTreeSnapshot {
  assertSafeSubpath(repoDir, mountFrom, "mount.from", { allowRoot: true });
  if (ref !== "HEAD") assertSafeGitRef(ref);
  const commit = resolveRefCommit(repoDir, ref);
  if (!commit) {
    return {
      commit: null,
      exists: false,
      isGitTree: true,
      files: [],
      readFile: () => {
        throw new Error(`Ref "${ref}" not found in ${repoDir}.`);
      },
      getMode: () => 0o100644,
      hasExactFile: () => false,
      findCaseInsensitiveFile: () => null,
      prefetch: () => {},
    };
  }

  const cleanFrom = normalizePosixRel(mountFrom);
  const pathEntry = inspectGitTreePath(repoDir, commit, cleanFrom, "mount.from");
  if (!pathEntry || pathEntry.type !== "tree") {
    return {
      commit,
      exists: false,
      isGitTree: true,
      files: [],
      readFile: () => {
        throw new Error(`Source folder "${mountFrom}" does not exist or is not a directory at ${commit}.`);
      },
      getMode: () => 0o100644,
      hasExactFile: () => false,
      findCaseInsensitiveFile: () => null,
      prefetch: () => {},
    };
  }

  // Never pass `-l` (`--long`) to `ls-tree`: on `--filter=blob:none` partial clones, `-l` forces Git
  // to make one lazy promisor network fetch per missing blob just to read file sizes!
  const lsArgs =
    cleanFrom === "." ? ["ls-tree", "-r", "-z", commit] : ["--literal-pathspecs", "ls-tree", "-r", "-z", commit, "--", cleanFrom];
  const rawTree = runGitBuffer(lsArgs, repoDir, { allowFailure: false });
  const entries = parseLsTreeEntries(rawTree, { withSize: false });
  const stripPrefix = cleanFrom === "." ? "" : `${cleanFrom}/`;

  const allEntries = new Map<string, { oid: string; mode: number }>(); // rel -> { oid, mode }
  const lowerIndex = new Map<string, string[]>(); // rel.toLowerCase() -> string[]
  const filteredFiles: string[] = [];

  for (const entry of entries) {
    // Skip submodules (`160000 commit`) and symlinks (`120000 blob`), matching `walkFilteredFiles`
    if (entry.type !== "blob" || entry.mode === "120000") continue;
    let rel: string;
    if (!stripPrefix) {
      rel = entry.path;
    } else if (entry.path.startsWith(stripPrefix)) {
      rel = entry.path.slice(stripPrefix.length);
    } else {
      continue;
    }
    if (!rel) continue;
    const segments = rel.split("/");
    if (segments.some((s) => s.toLowerCase() === ".git" || s === "node_modules")) continue;

    const mode = entry.mode === "100755" ? 0o100755 : 0o100644;
    allEntries.set(rel, { oid: entry.oid, mode });
    const lower = rel.toLowerCase();
    const bucket = lowerIndex.get(lower);
    if (bucket) bucket.push(rel);
    else lowerIndex.set(lower, [rel]);

    if (matchesPatterns(rel, include, exclude)) {
      filteredFiles.push(rel);
    }
  }

  filteredFiles.sort((a, b) => a.localeCompare(b));

  const blobCache = new Map<string, Buffer>();
  const prefetch = (rels: string[]): void => {
    const neededOids: string[] = [];
    for (const rel of rels) {
      const meta = allEntries.get(rel);
      if (meta && !blobCache.has(meta.oid)) {
        neededOids.push(meta.oid);
      }
    }
    if (neededOids.length === 0) return;
    const loaded = readGitBlobsBatch(repoDir, neededOids, null);
    for (const [oid, buf] of loaded.entries()) {
      blobCache.set(oid, buf);
    }
  };

  if (preload === "filtered" && filteredFiles.length > 0) {
    prefetch(filteredFiles);
  }

  return {
    commit,
    treeOid: pathEntry.oid,
    exists: true,
    isGitTree: true,
    files: filteredFiles,
    prefetch,
    readFile(rel: string): Buffer {
      const meta = allEntries.get(rel);
      if (!meta) {
        throw new Error(`File "${rel}" not found in Git tree ${commit}:${cleanFrom}.`);
      }
      if (!blobCache.has(meta.oid)) {
        prefetch([rel]);
      }
      return blobCache.get(meta.oid)!;
    },
    getBlobOid(rel: string): string | null {
      return allEntries.get(rel)?.oid ?? null;
    },
    getMode(rel: string): number {
      return allEntries.get(rel)?.mode ?? 0o100644;
    },
    hasExactFile(rel: string): boolean {
      return allEntries.has(rel);
    },
    findCaseInsensitiveFile(rel: string): string | null {
      const bucket = lowerIndex.get(rel.toLowerCase());
      if (!bucket) return null;
      return bucket.find((candidate) => candidate !== rel) ?? null;
    },
  };
}

/**
 * Per-consumer-repo lock so concurrent `graft pull`/`push`/`add`/`remove` calls on different mounts
 * in the same repository never clobber each other's `graft.json` updates.
 */
export function withRepoLock<T>(cwd: string, fn: () => T): T {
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
 * Never mutates the main checkout's active branch, `.git/config`, or dirty files.
 * When `sparsePath` is provided (and not `.`), checks out ONLY `sparsePath` + ancestor
 * `.gitignore`/`.gitattributes` files while keeping the full Git index populated via `read-tree`
 * so commits preserve every untouched file in the repository at 100x speed on large monorepos.
 */
export function withTempWorktree<T>(
  repoDir: string,
  {
    ref = "HEAD",
    branch = null,
    sparsePath = null,
  }: { ref?: string; branch?: string | null; sparsePath?: string | null },
  fn: (worktreeDir: string) => T,
): T {
  const cleanSparse = sparsePath ? normalizePosixRel(sparsePath) : null;
  const useSparse = Boolean(cleanSparse && cleanSparse !== ".");
  if (useSparse && cleanSparse) {
    const resolvedRef = resolveRefCommit(repoDir, ref);
    if (resolvedRef) {
      inspectGitTreePath(repoDir, resolvedRef, cleanSparse, "mount.from");
    }
  }

  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-wt-"));
  const wtDir = path.join(outerDir, "wt");
  const args = branch
    ? ["worktree", "add", "--force", ...(useSparse ? ["--no-checkout"] : []), "--no-track", "-B", branch, wtDir, ref]
    : ["worktree", "add", "--force", ...(useSparse ? ["--no-checkout"] : []), "--detach", wtDir, ref];
  try {
    runGit(args, repoDir);
    if (useSparse && cleanSparse) {
      // Populate full index from HEAD without modifying main repo `.git/config`, then materialize ONLY
      // ancestor ignore/attribute files + `cleanSparse` on disk so commits preserve the entire repo tree!
      runGit(["read-tree", "HEAD"], wtDir);
      const candidates = [".gitignore", ".gitattributes"];
      const segs = cleanSparse.split("/").filter(Boolean);
      let prefix = "";
      for (let i = 0; i < segs.length - 1; i++) {
        prefix = prefix ? `${prefix}/${segs[i]}` : segs[i];
        candidates.push(`${prefix}/.gitignore`, `${prefix}/.gitattributes`);
      }
      candidates.push(cleanSparse);

      const existing: string[] = [];
      for (const p of candidates) {
        const hit = runGitBuffer(["ls-tree", "-z", "HEAD", "--", p], wtDir, { allowFailure: true });
        const entries = parseLsTreeEntries(hit);
        const entry = entries.find((e) => e.path === p);
        if (entry && entry.mode !== "120000") {
          existing.push(p);
        }
      }
      if (existing.length > 0) {
        // `--literal-pathspecs` ensures routes like `app/[id]` or `routes/[...slug]` are never treated as Git globs!
        runGit(["--literal-pathspecs", "checkout", "HEAD", "--", ...existing], wtDir, {
          env: { GIT_TERMINAL_PROMPT: "0" },
        });
      }
    }
    try {
      return fn(wtDir);
    } finally {
      invalidateGraftSessionRepo(repoDir);
    }
  } finally {
    runGit(["worktree", "remove", "--force", wtDir], repoDir, { allowFailure: true });
    try {
      fs.rmSync(outerDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignore transient Windows handle contention on temp cleanup
    }
    runGit(["worktree", "prune"], repoDir, { allowFailure: true });
  }
}

function isCacheRepoPresent(cacheDir: string): boolean {
  const looksLikeRepo =
    fs.existsSync(path.join(cacheDir, ".git")) ||
    (fs.existsSync(path.join(cacheDir, "HEAD")) && fs.existsSync(path.join(cacheDir, "objects")));
  if (!looksLikeRepo) return false;
  return hasRemote(cacheDir, "origin") && Boolean(getHeadCommit(cacheDir));
}

/**
 * Non-destructively fetches `ref` from `origin` inside a linked local Git checkout (updating
 * `refs/remotes/origin/<branch>` under a per-repo lock without ever touching HEAD, local branches,
 * or uncommitted WIP). Gracefully returns false when offline or when no `origin` remote exists.
 */
export function fetchLinkedCheckoutRef(repoDir: string, ref: string): boolean {
  if (!repoDir || !ref || !isGitRepo(repoDir) || !hasRemote(repoDir, "origin")) return false;
  assertSafeGitRef(ref);
  // Immutable 40-char SHAs already present locally need zero network traffic
  if (isCommitSha(ref) && resolveRefCommit(repoDir, ref)) return true;

  let realDir = path.resolve(repoDir);
  try {
    realDir = fs.realpathSync(realDir);
  } catch {
    // ignore realpath failures
  }
  const lockKey = `local-${createHash("sha1").update(realDir).digest("hex").slice(0, 12)}`;
  const sessionFetchKey = `local:${realDir}#${ref}`;
  if (activeGraftSession?.fetchedKeys.has(sessionFetchKey)) {
    return true;
  }
  const fetched = withCacheLock(lockKey, () => {
    const gitEnv = { GIT_TERMINAL_PROMPT: "0" };
    if (isCommitSha(ref)) {
      return runGit(["fetch", "--depth", "1", "origin", "--", ref], repoDir, { allowFailure: true, env: gitEnv }) !== null;
    }
    if (ref.startsWith("refs/heads/")) {
      return Boolean(fetchRemoteBranchIfExists(repoDir, ref.slice("refs/heads/".length)));
    }
    if (ref.startsWith("refs/")) {
      return runGit(["fetch", "origin", "--", ref], repoDir, { allowFailure: true, env: gitEnv }) !== null;
    }
    if (fetchRemoteBranchIfExists(repoDir, ref)) return true;
    if (!resolveRefCommit(repoDir, `refs/tags/${ref}`)) {
      return (
        runGit(["fetch", "origin", "--", `+refs/tags/${ref}:refs/tags/${ref}`], repoDir, {
          allowFailure: true,
          env: gitEnv,
        }) !== null
      );
    }
    return false;
  });
  invalidateGraftSessionRepo(repoDir);
  if (activeGraftSession) {
    activeGraftSession.fetchedKeys.add(sessionFetchKey);
  }
  return fetched;
}

/**
 * Resolves a mount's source repository directory:
 * 1. Layered local links (`--local`, `GRAFT_LOCAL_<NAME>`, `.graft.local.json`, `~/.config/graft/links.json`, or `mount.local`)
 * 2. Direct local path in `mount.repo`
 * 3. Process-locked bare blobless remote Git cache (`~/.cache/graft/repos/<hash>`) with HTTPS/SSH fallback and branch/tag/SHA support.
 */
export function resolveSourceRepo(
  cwd: string,
  mount: Partial<GraftMountConfig>,
  {
    mountName = "",
    fetchRemote = false,
    allowClone = fetchRemote,
    fromLocal = false,
    localOverride = null,
  }: {
    mountName?: string;
    fetchRemote?: boolean;
    allowClone?: boolean;
    fromLocal?: boolean;
    localOverride?: string | null;
  } = {},
): ResolvedSourceRepo {
  const localHit = resolveLocalLink(cwd, mountName, mount, { localOverride });
  if (localHit) {
    if (fetchRemote && !fromLocal) {
      fetchLinkedCheckoutRef(localHit.dir, mount.ref || "main");
    }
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
  const sessionFetchKey = `remote:${key}`;
  const alreadyFetchedInSession = Boolean(activeGraftSession?.fetchedKeys.has(sessionFetchKey));

  if (!alreadyFetchedInSession || !isCacheRepoPresent(cacheDir)) {
    withCacheLock(`repo-${key}`, () => {
      const present = isCacheRepoPresent(cacheDir);
      if (!present) {
        if (!allowClone) {
          throw new Error(
            `Upstream "${repoSpec}" at ref "${ref}" is not cached locally yet. Pass --fetch (or run \`graft pull\`) to fetch it, or link a local checkout with \`graft link ${repoSpec || mountName} <path>\`.`,
          );
        }
        cloneRefIntoCache(candidates, ref, cacheDir);
        if (activeGraftSession) activeGraftSession.fetchedKeys.add(sessionFetchKey);
      } else if (fetchRemote && !activeGraftSession?.fetchedKeys.has(sessionFetchKey)) {
        const isLegacyWorkingTree = fs.existsSync(path.join(cacheDir, ".git"));
        if (isLegacyWorkingTree) {
          // Atomically upgrade legacy full-working-tree cache to lightweight bare blobless cache
          const upgradeDir = `${cacheDir}.upgrade-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
          const backupDir = `${cacheDir}.old-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
          let fellBackToInPlaceFetch = false;
          try {
            cloneRefIntoCache(candidates, ref, upgradeDir);
            try {
              fs.renameSync(cacheDir, backupDir);
            } catch (renameErr) {
              const code = (renameErr as NodeJS.ErrnoException)?.code;
              if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
                // On Windows when AV/Explorer holds a handle in the legacy working tree, keep operating cleanly
                try { fs.rmSync(upgradeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
                fetchRefInCache(cacheDir, ref);
                fellBackToInPlaceFetch = true;
              } else {
                throw renameErr;
              }
            }
            if (!fellBackToInPlaceFetch) {
              try {
                fs.renameSync(upgradeDir, cacheDir);
              } catch (swapErr) {
                try { fs.renameSync(backupDir, cacheDir); } catch { /* ignore */ }
                throw swapErr;
              }
              try {
                fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
              } catch {
                // Upgrade already succeeded; leave locked backup dir for `graft cache clean`
              }
              invalidateGraftSessionRepo(cacheDir);
            }
          } catch (err) {
            try { fs.rmSync(upgradeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
            throw err;
          }
        } else {
          fetchRefInCache(cacheDir, ref);
        }
        if (activeGraftSession) activeGraftSession.fetchedKeys.add(sessionFetchKey);
      }
    });
  }

  return { dir: cacheDir, isLocalCheckout: false, resolvedVia: "remote-cache" };
}

function usesCrlf(text: string): boolean {
  const crlf = text.indexOf("\r\n");
  if (crlf === -1) return false;
  const lf = text.indexOf("\n");
  return crlf < lf;
}

/**
 * Runs a real 3-way merge using `git merge-file -p` between base, local (ours), and upstream (theirs).
 * Normalizes EOLs cleanly for Git and restores CRLF when the local/upstream file uses CRLF.
 */
export function threeWayMerge(
  baseText: string,
  oursText: string,
  theirsText: string,
  labels: { ours?: string; base?: string; theirs?: string } = {},
): { content: string; conflict: boolean } {
  const preferCrlf = usesCrlf(oursText) || (!oursText.includes("\n") && usesCrlf(theirsText));
  const restoreEol = (s: string): string => (preferCrlf ? s.replace(/\r?\n/g, "\r\n") : s);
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
      const e = err as ExecErrorLike;
      if (typeof e?.status === "number" && e.status >= 1 && e.status <= 127 && e.stdout !== undefined) {
        return { content: restoreEol(String(e.stdout)), conflict: true };
      }
      throw err;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
