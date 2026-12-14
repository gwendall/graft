import fs from "node:fs";
import path from "node:path";
import type {
  GraftSourceManifest,
  PeerDependencyCheckResult,
  PeerDependencyStatus,
  SyncUpstreamSource,
} from "./types.js";

export const SOURCE_MANIFEST_FILENAME = "graft.source.json" as const;

const NPM_PKG_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * Parses and strictly validates an upstream `graft.source.json` manifest.
 * Pure metadata contract (zero code execution): declares peer dependencies,
 * native rebuild hints, default excludes, and human/agent notes.
 */
export function parseSourceManifest(raw: string, sourceLabel: string = SOURCE_MANIFEST_FILENAME): GraftSourceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${sourceLabel}: expected a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`Unsupported version "${String(obj.version)}" in ${sourceLabel}: expected version 1.`);
  }

  let peerDependencies: Record<string, string> | undefined;
  if (obj.peerDependencies !== undefined) {
    if (!obj.peerDependencies || typeof obj.peerDependencies !== "object" || Array.isArray(obj.peerDependencies)) {
      throw new Error(`Invalid "peerDependencies" in ${sourceLabel}: expected an object mapping package names to version ranges.`);
    }
    peerDependencies = Object.create(null) as Record<string, string>;
    for (const [pkg, range] of Object.entries(obj.peerDependencies as Record<string, unknown>)) {
      if (!NPM_PKG_NAME_RE.test(pkg) || pkg.length > 214) {
        throw new Error(`Invalid package name "${pkg}" in "peerDependencies" of ${sourceLabel}.`);
      }
      if (typeof range !== "string" || range.trim().length === 0 || /[\r\n\0]/.test(range)) {
        throw new Error(`Invalid version range for "${pkg}" in "peerDependencies" of ${sourceLabel}.`);
      }
      peerDependencies[pkg] = range.trim();
    }
  }

  let defaultExclude: string[] | undefined;
  if (obj.defaultExclude !== undefined) {
    if (!Array.isArray(obj.defaultExclude) || !obj.defaultExclude.every((x) => typeof x === "string" && x.trim().length > 0)) {
      throw new Error(`Invalid "defaultExclude" in ${sourceLabel}: expected an array of non-empty glob strings.`);
    }
    defaultExclude = obj.defaultExclude.map((x) => x.trim());
  }

  let nativeRebuild: boolean | undefined;
  if (obj.nativeRebuild !== undefined) {
    if (typeof obj.nativeRebuild !== "boolean") {
      throw new Error(`Invalid "nativeRebuild" in ${sourceLabel}: expected boolean.`);
    }
    nativeRebuild = obj.nativeRebuild;
  }

  let notes: string | undefined;
  if (obj.notes !== undefined) {
    if (typeof obj.notes !== "string") {
      throw new Error(`Invalid "notes" in ${sourceLabel}: expected string.`);
    }
    const trimmed = obj.notes.trim();
    if (trimmed.length > 0) notes = trimmed;
  }

  return {
    version: 1,
    ...(peerDependencies && Object.keys(peerDependencies).length > 0 ? { peerDependencies } : {}),
    ...(defaultExclude && defaultExclude.length > 0 ? { defaultExclude } : {}),
    ...(nativeRebuild !== undefined ? { nativeRebuild } : {}),
    ...(notes ? { notes } : {}),
  };
}

/**
 * Reads and validates `graft.source.json` from an upstream source snapshot if present.
 * Returns `null` when the upstream mount does not define a source manifest.
 */
export function readSourceManifestFromSource(source: SyncUpstreamSource): GraftSourceManifest | null {
  if (!source.exists || !source.hasExactFile(SOURCE_MANIFEST_FILENAME)) {
    return null;
  }
  const buf = source.readFile(SOURCE_MANIFEST_FILENAME);
  return parseSourceManifest(buf.toString("utf8"), `${source.srcLabel}/${SOURCE_MANIFEST_FILENAME}`);
}

interface SemverTuple {
  major: number;
  minor: number;
  patch: number;
}

function parseSemverLoose(raw: string): SemverTuple | null {
  const cleaned = raw.trim().replace(/^[~^=v]+/, "");
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: m[2] !== undefined ? Number(m[2]) : 0,
    patch: m[3] !== undefined ? Number(m[3]) : 0,
  };
}

function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function satisfiesSingleComparator(installed: SemverTuple, rawComp: string): boolean {
  const comp = rawComp.trim();
  if (!comp || comp === "*" || comp === "latest" || comp === "x" || comp === "X") return true;

  // Wildcard ranges like 1.x, 1.2.x, 1.*
  const wild = comp.match(/^(\d+)\.(?:(\d+)\.)?[xX*]$/);
  if (wild) {
    const maj = Number(wild[1]);
    if (installed.major !== maj) return false;
    if (wild[2] !== undefined && installed.minor !== Number(wild[2])) return false;
    return true;
  }

  if (comp.startsWith("^")) {
    const target = parseSemverLoose(comp.slice(1));
    if (!target) return true;
    if (compareSemver(installed, target) < 0) return false;
    if (target.major > 0) return installed.major === target.major;
    if (target.minor > 0) return installed.major === 0 && installed.minor === target.minor;
    return installed.major === 0 && installed.minor === 0 && installed.patch === target.patch;
  }

  if (comp.startsWith("~")) {
    const target = parseSemverLoose(comp.slice(1));
    if (!target) return true;
    if (compareSemver(installed, target) < 0) return false;
    return installed.major === target.major && installed.minor === target.minor;
  }

  if (comp.startsWith(">=")) {
    const target = parseSemverLoose(comp.slice(2));
    return target ? compareSemver(installed, target) >= 0 : true;
  }
  if (comp.startsWith("<=")) {
    const target = parseSemverLoose(comp.slice(2));
    return target ? compareSemver(installed, target) <= 0 : true;
  }
  if (comp.startsWith(">")) {
    const target = parseSemverLoose(comp.slice(1));
    return target ? compareSemver(installed, target) > 0 : true;
  }
  if (comp.startsWith("<")) {
    const target = parseSemverLoose(comp.slice(1));
    return target ? compareSemver(installed, target) < 0 : true;
  }
  if (comp.startsWith("=")) {
    const target = parseSemverLoose(comp.slice(1));
    return target ? compareSemver(installed, target) === 0 : true;
  }

  const exact = parseSemverLoose(comp);
  if (!exact) return true;
  return compareSemver(installed, exact) === 0;
}

/**
 * Lightweight zero-dependency semver range checker for peerDependency validation.
 * Gracefully allows workspace/catalog/git/file/npm-alias specs without false positives.
 */
export function satisfiesVersionRange(installedSpec: string, requiredRange: string): boolean {
  const installedTrim = installedSpec.trim();
  const reqTrim = requiredRange.trim();
  if (!reqTrim || reqTrim === "*" || reqTrim === "latest") return true;
  if (
    installedTrim.startsWith("workspace:") ||
    installedTrim.startsWith("catalog:") ||
    installedTrim.startsWith("file:") ||
    installedTrim.startsWith("link:") ||
    installedTrim.startsWith("git+") ||
    installedTrim.startsWith("http://") ||
    installedTrim.startsWith("https://") ||
    installedTrim === "*" ||
    installedTrim === "latest"
  ) {
    return true;
  }
  const installed = parseSemverLoose(installedTrim);
  if (!installed) return true;

  // Support `||` OR branches and whitespace-separated AND comparators
  const branches = reqTrim.split(/\s*\|\|\s*/).filter(Boolean);
  if (branches.length === 0) return true;
  return branches.some((branch) => {
    const parts = branch.trim().split(/\s+/).filter(Boolean);
    return parts.every((part) => satisfiesSingleComparator(installed, part));
  });
}

function collectCandidatePackageJsons(cwd: string, mountTo: string): string[] {
  const rootAbs = path.resolve(cwd);
  const startAbs = path.resolve(rootAbs, mountTo);
  const found: string[] = [];
  const seen = new Set<string>();
  let cur = startAbs;

  while (true) {
    const candidate = path.join(cur, "package.json");
    if (!seen.has(candidate) && fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
      seen.add(candidate);
      found.push(candidate);
    }
    if (cur === rootAbs) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    // Stop if we walked outside rootAbs
    const rel = path.relative(rootAbs, parent);
    if (rel.startsWith("..") || path.isAbsolute(rel)) break;
    cur = parent;
  }

  const rootPkg = path.join(rootAbs, "package.json");
  if (!seen.has(rootPkg) && fs.existsSync(rootPkg) && fs.lstatSync(rootPkg).isFile()) {
    found.push(rootPkg);
  }
  return found;
}

function readPackageDeps(pkgPath: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const merged: Record<string, string> = Object.create(null);
    for (const section of ["dependencies", "devDependencies", "peerDependencies"] as const) {
      const block = parsed[section];
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      for (const [k, v] of Object.entries(block as Record<string, unknown>)) {
        if (typeof v === "string" && !Object.hasOwn(merged, k)) {
          merged[k] = v;
        }
      }
    }
    return merged;
  } catch {
    return Object.create(null) as Record<string, string>;
  }
}

/**
 * Audits upstream `peerDependencies` against the consumer's nearest package.json (walking up to repo root).
 */
export function checkPeerDependencies(
  cwd: string,
  mountTo: string,
  peerDependencies: Record<string, string> | undefined,
): PeerDependencyCheckResult[] {
  if (!peerDependencies) return [];
  const entries = Object.entries(peerDependencies);
  if (entries.length === 0) return [];

  const pkgPaths = collectCandidatePackageJsons(cwd, mountTo);
  const loaded = pkgPaths.map((p) => ({
    absPath: p,
    relPath: path.relative(path.resolve(cwd), p).replace(/\\/g, "/") || "package.json",
    deps: readPackageDeps(p),
  }));
  const nearestRel = loaded[0]?.relPath ?? null;

  const results: PeerDependencyCheckResult[] = [];
  for (const [name, required] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    let installed: string | null = null;
    let foundIn: string | null = nearestRel;
    for (const pkg of loaded) {
      if (Object.hasOwn(pkg.deps, name)) {
        installed = pkg.deps[name];
        foundIn = pkg.relPath;
        break;
      }
    }
    let status: PeerDependencyStatus;
    if (installed === null) {
      status = "missing";
    } else if (satisfiesVersionRange(installed, required)) {
      status = "ok";
    } else {
      status = "incompatible";
    }
    results.push({
      name,
      required,
      installed,
      status,
      packageJson: foundIn,
    });
  }
  return results;
}
