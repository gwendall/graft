import fs from "node:fs";
import path from "node:path";

export const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

export const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);

const DEFAULT_EXCLUDES = [
  "node_modules/**",
  ".git/**",
  "dist/**",
  ".turbo/**",
  ".next/**",
  "**/.DS_Store",
  "graft.source.json",
];

export function hasGitPathSegment(p: string): boolean {
  return String(p)
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg.toLowerCase() === ".git");
}

export function isLocalRepoPath(repoSpec: unknown): boolean {
  if (typeof repoSpec !== "string") return false;
  const s = repoSpec.trim();
  return (
    s === "." ||
    s === ".." ||
    s.startsWith("/") ||
    s.startsWith("\\") ||
    s.startsWith("./") ||
    s.startsWith("../") ||
    s.startsWith(".\\") ||
    s.startsWith("..\\") ||
    /^[a-zA-Z]:[\\/]/.test(s)
  );
}

export function isFileRepoUrl(repoSpec: unknown): boolean {
  return typeof repoSpec === "string" && /^file:\/\//i.test(repoSpec.trim());
}

export function normalizePosixRel(p: string): string {
  const norm = path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/\/+$/g, "");
  if (norm === "." || norm === "") return ".";
  return norm.replace(/^\.\//, "");
}

export function joinSourceRelPath(mountFrom: string, relPath: string): string {
  const clean = normalizePosixRel(mountFrom);
  if (!clean || clean === ".") return relPath;
  return `${clean}/${relPath}`;
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizePosixRel(a).toLowerCase();
  const nb = normalizePosixRel(b).toLowerCase();
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * Checks whether any ancestor segment between `dstRoot` and `dstPath` is currently a regular file
 * or symlink (happens when upstream replaces a file `foo` with a directory `foo/index.ts`).
 */
export function findBlockingFileAncestor(dstRoot: string, dstPath: string): string | null {
  const rootResolved = path.resolve(dstRoot);
  const rootPrefix = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  let cur = path.dirname(path.resolve(dstPath));
  while (cur.startsWith(rootPrefix) && cur !== rootResolved) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isFile() || st.isSymbolicLink()) return cur;
    } catch {
      // path does not exist
    }
    cur = path.dirname(cur);
  }
  return null;
}

const RESERVED_CONTROL_FILES = new Set(["graft.json", ".graft.local.json"]);

export function isReservedControlPath(relPath: string): boolean {
  const firstSeg = relPath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .split("/")
    .find((s) => s.length > 0 && s !== ".");
  return Boolean(firstSeg && RESERVED_CONTROL_FILES.has(firstSeg.toLowerCase()));
}

/**
 * Validates that `subPath` resolves strictly inside `rootDir` (blocks `../` traversal, NUL bytes,
 * Windows drive letters, any `.git` path segment, and reserved graft control files for `mount.to`).
 * Set `allowRoot: true` only for `mount.from` when sharing an entire upstream repository (`.`).
 */
export function assertSafeSubpath(
  rootDir: string,
  subPath: string,
  label = "path",
  { allowRoot = false }: { allowRoot?: boolean } = {},
): string {
  if (typeof subPath !== "string" || subPath.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty relative path.`);
  }
  if (subPath.includes("\0")) {
    throw new Error(`Invalid ${label}: contains NUL byte.`);
  }
  if (path.isAbsolute(subPath) || /^[a-zA-Z]:[\\/]/.test(subPath)) {
    throw new Error(`Invalid ${label} "${subPath}": must be relative to repository root.`);
  }
  if (hasGitPathSegment(subPath)) {
    throw new Error(`Unsafe ${label} "${subPath}": accessing ".git" paths is not allowed.`);
  }
  const base = path.resolve(rootDir);
  const resolved = path.resolve(base, subPath);
  const rel = path.relative(base, resolved);
  if (rel === "" && allowRoot) {
    return resolved;
  }
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe ${label} "${subPath}": escapes repository root.`);
  }
  if (hasGitPathSegment(rel)) {
    throw new Error(`Unsafe ${label} "${subPath}": accessing ".git" paths is not allowed.`);
  }
  if (label === "mount.to" && isReservedControlPath(rel)) {
    throw new Error(`Unsafe ${label} "${subPath}": cannot overwrite graft control file.`);
  }
  return resolved;
}

/**
 * Walks every path segment strictly below `rootDir` up to and including `targetPath`
 * and throws if any existing segment is a symbolic link.
 * Allows `rootDir` itself to live under a symlinked parent (e.g. macOS `/var` -> `/private/var`),
 * while blocking symlink escapes at or inside `mount.to`, `mount.from`, subdirectories, or leaf files.
 */
export function assertNoSymlinkSegments(rootDir: string, targetPath: string, label = "path"): void {
  const base = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(base, target);
  if (!rel) return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe ${label} "${targetPath}": escapes repository root.`);
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cur = base;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(
        `Unsafe ${label}: "${path.relative(base, cur).replace(/\\/g, "/")}" is a symbolic link. Symlinks inside grafted paths are not allowed.`,
      );
    }
  }
}

const GLOB_CACHE = new Map<string, RegExp>();
const GLOB_CACHE_MAX = 2048;
const MAX_BRACE_DEPTH = 3;
const MAX_BRACE_GROUPS = 8;
const MAX_WILDCARD_BRACE_GROUPS = 1;
const MAX_WILDCARD_TOKENS = 12;

interface GlobCompileState {
  raw: string;
  wildcards: number;
  braceGroups: number;
  wildcardBraceGroups: number;
}

function findBraceGroup(str: string, startIdx: number): { parts: string[]; endIdx: number } | null {
  let depth = 0;
  const parts: string[] = [];
  let partStart = startIdx + 1;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        parts.push(str.slice(partStart, i));
        return parts.length > 1 ? { parts, endIdx: i } : null;
      }
    } else if (ch === "," && depth === 1) {
      parts.push(str.slice(partStart, i));
      partStart = i + 1;
    }
  }
  return null;
}

function compileGlobBody(normalized: string, state: GlobCompileState, depth = 0): string {
  let re = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      state.wildcards += 1;
      if (state.wildcards > MAX_WILDCARD_TOKENS) {
        throw new Error(`Unsafe glob pattern "${state.raw}": too many wildcard tokens.`);
      }
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const group = findBraceGroup(normalized, i);
      if (group) {
        if (depth + 1 > MAX_BRACE_DEPTH) {
          throw new Error(`Unsafe glob pattern "${state.raw}": brace nesting too deep.`);
        }
        state.braceGroups += 1;
        if (state.braceGroups > MAX_BRACE_GROUPS) {
          throw new Error(`Unsafe glob pattern "${state.raw}": too many brace groups.`);
        }
        const uniqueParts = [...new Set(group.parts)];
        if (uniqueParts.length === 1) {
          re += compileGlobBody(uniqueParts[0], state, depth);
        } else {
          if (uniqueParts.some((p) => p.includes("*"))) {
            state.wildcardBraceGroups += 1;
            if (state.wildcardBraceGroups > MAX_WILDCARD_BRACE_GROUPS) {
              throw new Error(`Unsafe glob pattern "${state.raw}": repeated wildcard brace alternations are not allowed.`);
            }
          }
          re += `(?:${uniqueParts.map((p) => compileGlobBody(p, state, depth + 1)).join("|")})`;
        }
        i = group.endIdx + 1;
      } else {
        re += "\\{";
        i += 1;
      }
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  return re;
}

/**
 * Minimal, dependency-free glob matcher supporting `*`, `**`, `?`, and `{a,b}` brace alternation,
 * with strict complexity bounds to prevent catastrophic regex backtracking (ReDoS).
 */
export function globToRegExp(pattern: string): RegExp {
  const cached = GLOB_CACHE.get(pattern);
  if (cached) return cached;
  let normalized = pattern.replace(/\\/g, "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  // Collapse redundant repeated `**/` or `**` segments to prevent regex backtracking
  normalized = normalized.replace(/(?:\*\*\/)+/g, "**/").replace(/\*{3,}/g, "**");
  const state = { raw: pattern, wildcards: 0, braceGroups: 0, wildcardBraceGroups: 0 };
  const body = compileGlobBody(normalized, state, 0);
  const compiled = new RegExp(`^${body}$`);
  if (GLOB_CACHE.size >= GLOB_CACHE_MAX) {
    GLOB_CACHE.clear();
  }
  GLOB_CACHE.set(pattern, compiled);
  return compiled;
}

export function isForkedFile(rel: string, mount?: { forked?: string[] } | null): boolean {
  return Array.isArray(mount?.forked) && mount.forked.length > 0 && matchesPatterns(rel, mount.forked);
}

export function matchesPatterns(relPath: string, include?: string[], exclude?: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/");
  const exc = [...DEFAULT_EXCLUDES, ...(exclude ?? [])];
  for (const p of exc) {
    const cleaned = p.replace(/\\/g, "/").replace(/^\.\//, "");
    // Trailing-slash excludes (e.g. "Tests/" or "UI/") match everything inside that directory
    if (cleaned.endsWith("/") && cleaned.length > 1) {
      const dirPattern = `${cleaned.replace(/\/+$/, "")}/**`;
      if (globToRegExp(dirPattern).test(norm)) return false;
      continue;
    }
    if (globToRegExp(p).test(norm)) return false;
  }
  const inc = include && include.length > 0 ? include : ["**/*"];
  for (const p of inc) {
    if (globToRegExp(p).test(norm)) return true;
  }
  return false;
}

export function walkFilteredFiles(
  rootDir: string,
  { include, exclude }: { include?: string[]; exclude?: string[] } = {},
): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const results: string[] = [];

  function visit(dir: string, prefix: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.toLowerCase() === ".git" || entry.name === "node_modules") continue;
      // Never follow symlinks inside source trees (prevents loops, dangling crashes & root escapes)
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, rel);
      } else if (entry.isFile()) {
        if (matchesPatterns(rel, include, exclude)) {
          results.push(rel);
        }
      }
    }
  }

  visit(rootDir, "");
  return results;
}

export function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  { mode }: { mode?: number } = {},
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.graft-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, content);
  if (typeof mode === "number" && process.platform !== "win32") {
    try {
      fs.chmodSync(tmpPath, mode & 0o777);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Windows fallback when destination is briefly locked or exists across rename
    if (process.platform === "win32") {
      try {
        fs.copyFileSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
        return;
      } catch {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function removeEmptyParents(startDir: string, stopDir: string): void {
  let cur = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  const stopPrefix = stop.endsWith(path.sep) ? stop : `${stop}${path.sep}`;
  while (cur.startsWith(stopPrefix) && cur !== stop) {
    try {
      const entries = fs.readdirSync(cur);
      if (entries.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * Case-exact existence check under `rootDir` (even on case-insensitive APFS/NTFS filesystems).
 */
export function exactPathExists(rootDir: string, rel: string): boolean {
  const segments = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  let cur = path.resolve(rootDir);
  for (const seg of segments) {
    let entries: string[];
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return false;
    }
    if (!entries.includes(seg)) return false;
    cur = path.join(cur, seg);
  }
  return true;
}

/**
 * Finds an existing on-disk relative path in `rootDir` that matches `rel` case-insensitively
 * with different casing (e.g. `Foo.ts` when `rel` is `foo.ts`).
 */
export function findCaseInsensitiveMatch(rootDir: string, rel: string): string | null {
  const segments = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  let cur = path.resolve(rootDir);
  const actualSegs: string[] = [];
  for (const seg of segments) {
    let entries: string[];
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return null;
    }
    if (entries.includes(seg)) {
      actualSegs.push(seg);
      cur = path.join(cur, seg);
      continue;
    }
    const lower = seg.toLowerCase();
    const match = entries.find((e) => e.toLowerCase() === lower);
    if (!match) return null;
    actualSegs.push(match);
    cur = path.join(cur, match);
  }
  const actualRel = actualSegs.join("/");
  return actualRel === rel ? null : actualRel;
}

/**
 * Checks whether a directory-case-changing rename (`oldRel` -> `newRel`) on a case-insensitive FS
 * will be blocked because an old-cased parent directory still contains entries outside `vacatingSet`.
 * Returns the blocking relative path (string) or `null` if the directory can be cleanly renamed.
 */
export function findDirCaseBlocker(
  rootDir: string,
  oldRel: string,
  newRel: string,
  vacatingSet: Set<string>,
): string | null {
  const oldSegs = oldRel.replace(/\\/g, "/").split("/").filter(Boolean);
  const newSegs = newRel.replace(/\\/g, "/").split("/").filter(Boolean);
  const dirLen = Math.min(oldSegs.length, newSegs.length) - 1;
  if (dirLen <= 0) return null;

  for (let i = 0; i < dirLen; i++) {
    if (oldSegs[i] === newSegs[i]) continue;
    if (oldSegs[i].toLowerCase() !== newSegs[i].toLowerCase()) break;
    const oldDirRel = oldSegs.slice(0, i + 1).join("/");
    const newDirRel = newSegs.slice(0, i + 1).join("/");
    if (!exactPathExists(rootDir, oldDirRel) || exactPathExists(rootDir, newDirRel)) continue;
    // Detect case-insensitive collision on this exact directory with zero writes:
    if (!fs.existsSync(path.join(rootDir, newDirRel))) continue;

    // Walk all entries under oldDirRel (including hidden/untracked/excluded files, empty subdirs, and symlinks)
    const walkCheck = (dirAbs: string, prefixRel: string): string | null => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return null;
      }
      if (entries.length === 0) {
        // An empty subdirectory will not be removed by removeEmptyParents() climbing moved files' own parents!
        return prefixRel;
      }
      for (const e of entries) {
        const rel = `${prefixRel}/${e.name}`;
        if (e.isSymbolicLink()) return rel;
        if (e.isDirectory()) {
          const hit = walkCheck(path.join(dirAbs, e.name), rel);
          if (hit) return hit;
        } else if (!vacatingSet.has(rel)) {
          return rel;
        }
      }
      return null;
    };
    const blocker = walkCheck(path.join(rootDir, oldDirRel), oldDirRel);
    if (blocker) return blocker;
  }
  return null;
}

/**
 * Checks whether any ancestor directory of `rel` already exists on disk with different casing
 * on a case-insensitive filesystem (e.g. `Components/` exists when writing `components/new.ts`).
 * Returns the conflicting on-disk directory relative path or `null`.
 */
export function findMismatchedAncestorDir(rootDir: string, rel: string): string | null {
  const segs = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let i = 0; i < segs.length - 1; i++) {
    const dirRel = segs.slice(0, i + 1).join("/");
    if (exactPathExists(rootDir, dirRel)) continue;
    const absDir = path.join(rootDir, dirRel);
    if (fs.existsSync(absDir)) {
      const actual = findCaseInsensitiveMatch(rootDir, dirRel);
      if (actual && actual !== dirRel) return actual;
    }
  }
  return null;
}
