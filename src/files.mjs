import fs from "node:fs";
import path from "node:path";

const DEFAULT_EXCLUDES = [
  "node_modules/**",
  ".git/**",
  "dist/**",
  ".turbo/**",
  ".next/**",
  "**/.DS_Store",
];

/**
 * Validates that `subPath` resolves strictly inside `rootDir` (blocks `../` traversal and NUL bytes).
 * Set `allowRoot: true` only for `mount.from` when sharing an entire upstream repository (`.`).
 */
export function assertSafeSubpath(rootDir, subPath, label = "path", { allowRoot = false } = {}) {
  if (typeof subPath !== "string" || subPath.trim().length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty relative path.`);
  }
  if (subPath.includes("\0")) {
    throw new Error(`Invalid ${label}: contains NUL byte.`);
  }
  if (path.isAbsolute(subPath)) {
    throw new Error(`Invalid ${label} "${subPath}": must be relative to repository root.`);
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
  return resolved;
}

/**
 * Minimal, dependency-free glob matcher supporting `*`, `**`, and `?`.
 */
export function globToRegExp(pattern) {
  let normalized = pattern.replace(/\\/g, "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  let re = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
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
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchesPatterns(relPath, include, exclude) {
  const norm = relPath.replace(/\\/g, "/");
  const exc = [...DEFAULT_EXCLUDES, ...(exclude ?? [])];
  for (const p of exc) {
    if (globToRegExp(p).test(norm)) return false;
  }
  const inc = include && include.length > 0 ? include : ["**/*"];
  for (const p of inc) {
    if (globToRegExp(p).test(norm)) return true;
  }
  return false;
}

export function walkFilteredFiles(rootDir, { include, exclude } = {}) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];

  function visit(dir, prefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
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

export function writeFileAtomic(filePath, content, { mode } = {}) {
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

export function removeEmptyParents(startDir, stopDir) {
  let cur = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (cur.startsWith(stop) && cur !== stop) {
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
