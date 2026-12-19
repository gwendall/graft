import fs from "node:fs";
import path from "node:path";
import { getCacheRoot, inspectLockPath, reclaimStaleLock, runGit, withCacheLock } from "./git.js";
import { normalizeRepoKey } from "./links.js";
import type { CacheCleanResult, CacheInspectResult, CacheLockInfo, CacheRepoInfo } from "./types.js";

const TEMP_CACHE_DIR_RE = /\.(?:upgrade|old|init)-/;

/**
 * Formats a byte count into a concise human-readable string (e.g. `12.4 MB`, `3.1 GB`).
 */
export function formatBytes(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function getDirSizeBytes(rootPath: string): number {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootPath);
  } catch {
    return 0;
  }
  if (rootStat.isSymbolicLink()) return rootStat.size || 0;
  if (rootStat.isFile()) return rootStat.size || 0;
  if (!rootStat.isDirectory()) return 0;

  let total = 0;
  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) {
          total += st.size || 0;
        } else if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          total += st.size || 0;
        }
      } catch {
        // ignore races / unreadable entries
      }
    }
  }
  return total;
}

/**
 * Reads bare, partial-clone, and origin URL metadata in a single `git config --list --local` call
 * (avoids spawning 3 separate git processes per cached repository).
 */
function readCachedRepoMeta(repoPath: string): { bare: boolean; partial: boolean; url: string | null } {
  const raw = runGit(["config", "--list", "--local"], repoPath, { allowFailure: true });
  let bare = false;
  let partial = false;
  let url: string | null = null;
  if (raw) {
    for (const line of raw.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const k = line.slice(0, eq).toLowerCase();
      const v = line.slice(eq + 1);
      if (k === "core.bare") bare = v.toLowerCase() === "true";
      else if (k === "remote.origin.promisor") partial = v.toLowerCase() === "true";
      else if (k === "remote.origin.url") url = v;
    }
  } else {
    bare = fs.existsSync(path.join(repoPath, "HEAD")) && !fs.existsSync(path.join(repoPath, ".git"));
  }
  return { bare, partial, url };
}

/**
 * Inspects graft's remote cache (`~/.cache/graft` or `$GRAFT_CACHE_DIR`):
 * reports disk usage, bare/partial-clone status per cached repo, and any stale locks.
 * Pass `{ fast: true }` to skip walking legacy full-checkout working trees (keeps `graft doctor` instant).
 */
export function inspectCache({ fast = false }: { fast?: boolean } = {}): CacheInspectResult {
  const root = getCacheRoot();
  const reposDir = path.join(root, "repos");
  const locksDir = path.join(root, "locks");

  const repos: CacheRepoInfo[] = [];
  let totalBytes = 0;
  let legacyCount = 0;

  if (fs.existsSync(reposDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(reposDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const repoPath = path.join(reposDir, entry.name);
      if (TEMP_CACHE_DIR_RE.test(entry.name)) {
        if (!fast) {
          totalBytes += getDirSizeBytes(repoPath);
        }
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(repoPath);
      } catch {
        continue;
      }
      const { bare, partial, url } = readCachedRepoMeta(repoPath);
      const bytes = fast && !bare ? getDirSizeBytes(path.join(repoPath, ".git")) : getDirSizeBytes(repoPath);
      totalBytes += bytes;
      if (!bare) legacyCount += 1;
      repos.push({
        key: entry.name,
        path: repoPath,
        url,
        bare,
        partial,
        bytes,
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  repos.sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key));

  const staleLocks: CacheLockInfo[] = [];
  const activeLocks: CacheLockInfo[] = [];
  if (fs.existsSync(locksDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(locksDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.name.endsWith(".lock")) continue;
      const info = inspectLockPath(path.join(locksDir, entry.name));
      if (!info) continue;
      if (info.stale) staleLocks.push(info);
      else activeLocks.push(info);
    }
  }

  return {
    root,
    reposDir,
    locksDir,
    totalBytes,
    legacyCount,
    repos,
    staleLocks,
    activeLocks,
  };
}

/**
 * Removes cached remote repositories (all, or matching a specific repo slug/URL/cache key)
 * and atomically reclaims stale lock directories without disturbing active locks.
 */
export function cleanCache({
  target = null,
  pruneLocks = true,
}: { target?: string | null; pruneLocks?: boolean } = {}): CacheCleanResult {
  const info = inspectCache();
  const normTarget = target ? normalizeRepoKey(target) : null;
  const removedRepos: Array<{ key: string; url: string | null; bytes: number }> = [];
  let freedBytes = 0;
  let skippedActiveLocks = 0;

  for (const repo of info.repos) {
    if (target) {
      const urlMatch =
        repo.url === target || (repo.url && normTarget && normalizeRepoKey(repo.url) === normTarget);
      if (repo.key !== target && !urlMatch) continue;
    }

    const lockPath = path.join(info.locksDir, `repo-${repo.key}.lock`);
    const lockInfo = inspectLockPath(lockPath);
    if (lockInfo && !lockInfo.stale) {
      skippedActiveLocks += 1;
      continue;
    }

    let removed = false;
    try {
      withCacheLock(
        `repo-${repo.key}`,
        () => {
          if (fs.existsSync(repo.path)) {
            fs.rmSync(repo.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            removed = true;
          }
        },
        { timeoutMs: 2_000 },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Timed out waiting for graft cache lock")) {
        skippedActiveLocks += 1;
        continue;
      }
      throw err;
    }
    if (removed) {
      removedRepos.push({ key: repo.key, url: repo.url, bytes: repo.bytes });
      freedBytes += repo.bytes;
    }
  }

  // Clean orphaned staging/upgrade/backup temp directories older than 5 minutes when cleaning all
  if (!target && fs.existsSync(info.reposDir)) {
    try {
      for (const entry of fs.readdirSync(info.reposDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!TEMP_CACHE_DIR_RE.test(entry.name)) continue;
        const p = path.join(info.reposDir, entry.name);
        try {
          const st = fs.lstatSync(p);
          if (Date.now() - st.mtimeMs > 5 * 60_000) {
            const bytes = getDirSizeBytes(p);
            fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            freedBytes += bytes;
          }
        } catch {
          // ignore locked temp dirs
        }
      }
    } catch {
      // ignore
    }
  }

  const removedLocks: string[] = [];
  if (pruneLocks) {
    for (const lock of info.staleLocks) {
      if (reclaimStaleLock(lock.path)) {
        removedLocks.push(lock.name);
      }
    }
  }

  return {
    root: info.root,
    removedRepos,
    freedBytes,
    removedLocks,
    skippedActiveLocks,
  };
}

/**
 * Opportunistically reclaims provably dead-PID stale lock directories older than `minAgeMs`.
 * Never touches active locks, PID-less locks, or locks whose owner process is still alive.
 * Intended for mutating operations (`pull`, `push`, `reconcile`) so dead locks from crashed
 * processes self-heal without making `inspectCache`/`doctor` mutate disk.
 */
export function pruneDeadStaleLocks({ minAgeMs = 60_000 }: { minAgeMs?: number } = {}): string[] {
  const locksDir = path.join(getCacheRoot(), "locks");
  if (!fs.existsSync(locksDir)) return [];
  const removed: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(locksDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.name.endsWith(".lock")) continue;
    const lockPath = path.join(locksDir, entry.name);
    const info = inspectLockPath(lockPath);
    if (info && info.stale && info.pid !== null && !info.alive && info.ageMs >= minAgeMs) {
      if (reclaimStaleLock(lockPath)) {
        removed.push(info.name);
      }
    }
  }
  return removed;
}
