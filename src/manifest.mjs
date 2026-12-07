import fs from "node:fs";
import path from "node:path";
import { isReservedControlPath, writeFileAtomic } from "./files.mjs";

export const MANIFEST_FILENAME = "graft.json";

export function manifestPath(cwd) {
  return path.join(cwd, MANIFEST_FILENAME);
}

/**
 * Walks up parent directories from `startDir` to locate the nearest `graft.json`
 * (stopping at the Git repository root or filesystem root).
 * Returns `{ root, hasManifest }` so nested subdirectory invocations work just like `git`/`npm`.
 */
export function findProjectRoot(startDir, { preferGitRoot = false } = {}) {
  let cur = path.resolve(startDir);
  let gitRoot = null;

  while (true) {
    if (fs.existsSync(path.join(cur, MANIFEST_FILENAME))) {
      return { root: cur, hasManifest: true };
    }
    if (!gitRoot && fs.existsSync(path.join(cur, ".git"))) {
      gitRoot = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (preferGitRoot && gitRoot) {
    return { root: gitRoot, hasManifest: false };
  }
  return { root: path.resolve(startDir), hasManifest: false };
}

const FORBIDDEN_MOUNT_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

function hasGitSegment(p) {
  return p
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg.toLowerCase() === ".git");
}

export function readManifest(cwd) {
  const fp = manifestPath(cwd);
  if (!fs.existsSync(fp)) {
    return { version: 1, mounts: Object.create(null) };
  }
  const raw = fs.readFileSync(fp, "utf8");
  if (/^<{7}\s/m.test(raw) && /^={7}\r?$/m.test(raw) && /^>{7}\s/m.test(raw)) {
    throw new Error(
      `${fp} contains unresolved Git merge conflict markers. Resolve the conflicts in ${MANIFEST_FILENAME}, then run \`graft pull\` or \`graft check\`.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse ${fp}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !parsed.mounts ||
    typeof parsed.mounts !== "object" ||
    Array.isArray(parsed.mounts)
  ) {
    throw new Error(`Invalid ${fp}: expected { "version": 1, "mounts": { ... } }`);
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error(`Unsupported version "${String(parsed.version)}" in ${fp}: expected version 1.`);
  }
  const safeMounts = Object.create(null);
  for (const [mName, m] of Object.entries(parsed.mounts)) {
    if (FORBIDDEN_MOUNT_NAMES.has(mName)) {
      throw new Error(`Invalid mount name "${mName}" in ${fp}.`);
    }
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      throw new Error(`Invalid mount "${mName}" in ${fp}: expected object.`);
    }
    if (
      typeof m.from !== "string" ||
      m.from.trim().length === 0 ||
      m.from.includes("\0") ||
      path.isAbsolute(m.from) ||
      /^[a-zA-Z]:[\\/]/.test(m.from) ||
      m.from.split(/[\\/]/).includes("..") ||
      hasGitSegment(m.from)
    ) {
      throw new Error(`Unsafe "from" path "${String(m.from)}" in mount "${mName}" of ${fp}.`);
    }
    if (
      typeof m.to !== "string" ||
      m.to.trim().length === 0 ||
      m.to.trim() === "." ||
      m.to.trim() === "./" ||
      m.to.includes("\0") ||
      path.isAbsolute(m.to) ||
      /^[a-zA-Z]:[\\/]/.test(m.to) ||
      m.to.split(/[\\/]/).includes("..") ||
      hasGitSegment(m.to) ||
      isReservedControlPath(m.to)
    ) {
      throw new Error(`Unsafe "to" path "${String(m.to)}" in mount "${mName}" of ${fp}.`);
    }
    if (m.header !== undefined && typeof m.header !== "boolean") {
      throw new Error(`Invalid "header" in mount "${mName}" of ${fp}: expected boolean.`);
    }
    if (m.local !== undefined && (typeof m.local !== "string" || m.local.trim().length === 0)) {
      throw new Error(`Invalid "local" in mount "${mName}" of ${fp}: expected non-empty string.`);
    }
    for (const listKey of ["include", "exclude", "forked"]) {
      if (m[listKey] !== undefined) {
        if (!Array.isArray(m[listKey]) || !m[listKey].every((x) => typeof x === "string")) {
          throw new Error(`Invalid "${listKey}" in mount "${mName}" of ${fp}: expected an array of glob strings.`);
        }
      }
    }
    if (m.mode !== undefined && m.mode !== "both" && m.mode !== "pull") {
      throw new Error(`Invalid "mode" "${String(m.mode)}" in mount "${mName}" of ${fp}: expected "both" or "pull".`);
    }
    if (m.files !== undefined && (!m.files || typeof m.files !== "object" || Array.isArray(m.files))) {
      throw new Error(`Invalid "files" in mount "${mName}" of ${fp}: expected an object mapping relative paths to hashes.`);
    }
    if (m.commit !== undefined && m.commit !== null) {
      if (typeof m.commit !== "string" || (m.commit !== "local" && !/^[0-9a-f]{7,40}$/i.test(m.commit))) {
        throw new Error(`Unsafe commit "${String(m.commit)}" in mount "${mName}" of ${fp}.`);
      }
    }
    if (m.ref !== undefined && m.ref !== null) {
      if (typeof m.ref !== "string" || m.ref.trim().length === 0 || m.ref.startsWith("-") || /[\s\0~^:?*[\\]/.test(m.ref) || m.ref.includes("..") || m.ref.includes("@{")) {
        throw new Error(`Unsafe ref "${String(m.ref)}" in mount "${mName}" of ${fp}.`);
      }
    }
    if (m.repo !== undefined && m.repo !== null) {
      if (typeof m.repo !== "string" || m.repo.trim().length === 0 || m.repo.startsWith("-") || m.repo.includes("\0") || /\s/.test(m.repo)) {
        throw new Error(`Unsafe repo "${String(m.repo)}" in mount "${mName}" of ${fp}.`);
      }
      if (m.repo.includes("://") && !/^(?:https?|ssh|git|file):\/\//i.test(m.repo)) {
        throw new Error(`Unsupported repo URL scheme "${m.repo}" in mount "${mName}" of ${fp}.`);
      }
    }
    const safeFiles = Object.create(null);
    if (m.files && typeof m.files === "object" && !Array.isArray(m.files)) {
      for (const [rel, hash] of Object.entries(m.files)) {
        if (
          typeof rel !== "string" ||
          rel.trim().length === 0 ||
          rel.includes("\0") ||
          path.isAbsolute(rel) ||
          /^[a-zA-Z]:[\\/]/.test(rel) ||
          rel.split(/[\\/]/).includes("..") ||
          hasGitSegment(rel)
        ) {
          throw new Error(
            `Unsafe file entry "${rel}" in mount "${mName}" of ${fp}: paths must stay relative inside the mount directory and cannot access ".git".`,
          );
        }
        if (typeof hash !== "string") {
          throw new Error(`Invalid hash for "${rel}" in mount "${mName}" of ${fp}: expected string.`);
        }
        safeFiles[rel] = hash;
      }
    }
    const safeFileCommits = Object.create(null);
    let hasFileCommits = false;
    if (m.fileCommits !== undefined) {
      if (!m.fileCommits || typeof m.fileCommits !== "object" || Array.isArray(m.fileCommits)) {
        throw new Error(`Invalid "fileCommits" in mount "${mName}" of ${fp}: expected an object mapping relative paths to commits.`);
      }
      for (const [rel, cSha] of Object.entries(m.fileCommits)) {
        if (
          typeof rel !== "string" ||
          rel.trim().length === 0 ||
          rel.includes("\0") ||
          path.isAbsolute(rel) ||
          /^[a-zA-Z]:[\\/]/.test(rel) ||
          rel.split(/[\\/]/).includes("..") ||
          hasGitSegment(rel)
        ) {
          throw new Error(
            `Unsafe fileCommits entry "${rel}" in mount "${mName}" of ${fp}: paths must stay relative inside the mount directory and cannot access ".git".`,
          );
        }
        if (typeof cSha !== "string" || (cSha !== "local" && !/^[0-9a-f]{7,40}$/i.test(cSha))) {
          throw new Error(`Unsafe fileCommits commit "${String(cSha)}" for "${rel}" in mount "${mName}" of ${fp}.`);
        }
        safeFileCommits[rel] = cSha;
        hasFileCommits = true;
      }
    }
    safeMounts[mName] = {
      ...m,
      files: safeFiles,
      ...(hasFileCommits ? { fileCommits: safeFileCommits } : {}),
    };
    if (!hasFileCommits) {
      delete safeMounts[mName].fileCommits;
    }
  }
  return {
    version: parsed.version ?? 1,
    mounts: safeMounts,
  };
}

export function writeManifest(cwd, manifest) {
  const sortedMounts = Object.create(null);
  for (const name of Object.keys(manifest.mounts).sort()) {
    const m = manifest.mounts[name];
    const sortedFiles = Object.create(null);
    if (m.files) {
      for (const f of Object.keys(m.files).sort()) {
        sortedFiles[f] = m.files[f];
      }
    }
    const sortedFileCommits = Object.create(null);
    let hasSortedFileCommits = false;
    if (m.fileCommits) {
      for (const f of Object.keys(m.fileCommits).sort()) {
        if (Object.hasOwn(sortedFiles, f)) {
          sortedFileCommits[f] = m.fileCommits[f];
          hasSortedFileCommits = true;
        }
      }
    }
    sortedMounts[name] = {
      repo: m.repo,
      ...(m.local ? { local: m.local } : {}),
      from: m.from,
      to: m.to,
      ref: m.ref ?? "main",
      ...(m.mode ? { mode: m.mode } : {}),
      ...(m.include ? { include: m.include } : {}),
      ...(m.exclude ? { exclude: m.exclude } : {}),
      ...(m.forked && m.forked.length > 0 ? { forked: m.forked } : {}),
      header: m.header !== false,
      ...(m.commit ? { commit: m.commit } : {}),
      ...(hasSortedFileCommits ? { fileCommits: sortedFileCommits } : {}),
      files: sortedFiles,
    };
  }
  const normalized = {
    version: manifest.version ?? 1,
    mounts: sortedMounts,
  };
  writeFileAtomic(manifestPath(cwd), `${JSON.stringify(normalized, null, 2)}\n`);
}
