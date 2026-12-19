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

function readWorkspacePatterns(rootAbs: string): string[] {
  const patterns: string[] = [];

  // 1. pnpm-workspace.yaml (minimal zero-dep YAML list parser for `packages:`)
  const pnpmWs = path.join(rootAbs, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWs) && fs.lstatSync(pnpmWs).isFile()) {
    try {
      const raw = fs.readFileSync(pnpmWs, "utf8");
      let inPackages = false;
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.replace(/\s+#.*$/, "");
        if (!line.trim()) continue;
        if (/^packages\s*:\s*$/.test(line.trim())) {
          inPackages = true;
          continue;
        }
        if (inPackages) {
          const item = line.match(/^\s+-\s+(.+?)\s*$/);
          if (item) {
            const val = item[1].replace(/^['"]|['"]$/g, "").trim();
            if (val) patterns.push(val);
          } else if (!/^\s/.test(line)) {
            inPackages = false;
          }
        }
      }
    } catch {
      // ignore unreadable pnpm-workspace.yaml
    }
  }

  // 2. package.json `workspaces` (npm / yarn / bun)
  const rootPkg = path.join(rootAbs, "package.json");
  if (patterns.length === 0 && fs.existsSync(rootPkg) && fs.lstatSync(rootPkg).isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(rootPkg, "utf8")) as Record<string, unknown>;
      const ws = parsed.workspaces;
      const list = Array.isArray(ws)
        ? ws
        : ws && typeof ws === "object" && Array.isArray((ws as Record<string, unknown>).packages)
          ? ((ws as Record<string, unknown>).packages as unknown[])
          : [];
      for (const item of list) {
        if (typeof item === "string" && item.trim()) patterns.push(item.trim());
      }
    } catch {
      // ignore invalid root package.json
    }
  }

  return patterns;
}

function expandWorkspacePatternDirs(rootAbs: string, pattern: string): string[] {
  const clean = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!clean || clean.includes("..")) return [];
  const segs = clean.split("/").filter(Boolean);
  const out: string[] = [];

  const walk = (dir: string, idx: number, depth: number): void => {
    if (depth > 4) return;
    if (idx >= segs.length) {
      out.push(dir);
      return;
    }
    const seg = segs[idx];
    if (seg === "**") {
      // Match zero or more directories
      walk(dir, idx + 1, depth);
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        if (e.name === "node_modules" || e.name === ".git" || e.name.startsWith(".")) continue;
        walk(path.join(dir, e.name), idx, depth + 1);
      }
      return;
    }
    if (seg.includes("*")) {
      const re = new RegExp(`^${seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        if (e.name === "node_modules" || e.name === ".git") continue;
        if (re.test(e.name)) {
          walk(path.join(dir, e.name), idx + 1, depth + 1);
        }
      }
      return;
    }
    const next = path.join(dir, seg);
    try {
      const st = fs.lstatSync(next);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(next, idx + 1, depth + 1);
      }
    } catch {
      // missing
    }
  };

  walk(rootAbs, 0, 0);
  return out;
}

function collectWorkspacePackageJsons(rootAbs: string, excludeSeen: Set<string>): string[] {
  const rawPatterns = readWorkspacePatterns(rootAbs);
  if (rawPatterns.length === 0) return [];

  const positive = rawPatterns.filter((p) => !p.startsWith("!"));
  const negative = rawPatterns
    .filter((p) => p.startsWith("!"))
    .map((p) => p.slice(1).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""));

  const isExcluded = (relDir: string): boolean =>
    negative.some((neg) => relDir === neg || relDir.startsWith(`${neg}/`));

  const found: string[] = [];
  const seen = new Set<string>(excludeSeen);
  for (const pat of positive) {
    for (const dir of expandWorkspacePatternDirs(rootAbs, pat)) {
      const relDir = path.relative(rootAbs, dir).replace(/\\/g, "/");
      if (isExcluded(relDir)) continue;
      const pkg = path.join(dir, "package.json");
      if (!seen.has(pkg) && fs.existsSync(pkg) && fs.lstatSync(pkg).isFile()) {
        seen.add(pkg);
        found.push(pkg);
      }
    }
  }
  found.sort((a, b) => a.localeCompare(b));
  return found;
}

function collectExplicitPackageJsons(rootAbs: string, peerDepsFrom: string | string[]): string[] {
  const list = Array.isArray(peerDepsFrom) ? peerDepsFrom : [peerDepsFrom];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const target = path.resolve(rootAbs, raw.trim());
    const rel = path.relative(rootAbs, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const candidate =
      fs.existsSync(target) && fs.lstatSync(target).isDirectory() ? path.join(target, "package.json") : target;
    if (!seen.has(candidate) && fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
      seen.add(candidate);
      found.push(candidate);
    }
  }
  return found;
}

function collectCandidatePackageJsons(cwd: string, mountTo: string): { ancestors: string[]; hasOwnPackageJson: boolean } {
  const rootAbs = path.resolve(cwd);
  const startAbs = path.resolve(rootAbs, mountTo);
  const found: string[] = [];
  const seen = new Set<string>();
  let hasOwnPackageJson = false;
  let cur = startAbs;

  while (true) {
    const candidate = path.join(cur, "package.json");
    if (!seen.has(candidate) && fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
      seen.add(candidate);
      found.push(candidate);
      if (cur !== rootAbs) {
        hasOwnPackageJson = true;
      }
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
  return { ancestors: found, hasOwnPackageJson };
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
 * In workspace monorepos (`pnpm-workspace.yaml` or `package.json#workspaces`), when a mount lives in a
 * shared directory without its own package.json (e.g. `packages/vendor/...`), also checks workspace
 * members so apps declaring the dependency (e.g. `apps/web/package.json`) don't trigger false positives.
 */
export function checkPeerDependencies(
  cwd: string,
  mountTo: string,
  peerDependencies: Record<string, string> | undefined,
  opts: { peerDepsFrom?: string | string[] } = {},
): PeerDependencyCheckResult[] {
  if (!peerDependencies) return [];
  const entries = Object.entries(peerDependencies);
  if (entries.length === 0) return [];

  const rootAbs = path.resolve(cwd);
  const loadPkg = (p: string) => ({
    absPath: p,
    relPath: path.relative(rootAbs, p).replace(/\\/g, "/") || "package.json",
    deps: readPackageDeps(p),
  });

  if (opts.peerDepsFrom) {
    const explicit = collectExplicitPackageJsons(rootAbs, opts.peerDepsFrom).map(loadPkg);
    const nearestRel = explicit[0]?.relPath ?? null;
    return entries
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, required]) => {
        let installed: string | null = null;
        let foundIn: string | null = nearestRel;
        for (const pkg of explicit) {
          if (Object.hasOwn(pkg.deps, name)) {
            installed = pkg.deps[name];
            foundIn = pkg.relPath;
            break;
          }
        }
        const status: PeerDependencyStatus =
          installed === null ? "missing" : satisfiesVersionRange(installed, required) ? "ok" : "incompatible";
        return { name, required, installed, status, packageJson: foundIn };
      });
  }

  const { ancestors, hasOwnPackageJson } = collectCandidatePackageJsons(cwd, mountTo);
  const loadedAncestors = ancestors.map(loadPkg);
  const workspacePkgs = !hasOwnPackageJson
    ? collectWorkspacePackageJsons(rootAbs, new Set(ancestors)).map(loadPkg)
    : [];
  const nearestRel = loadedAncestors[0]?.relPath ?? null;

  const results: PeerDependencyCheckResult[] = [];
  for (const [name, required] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    let installed: string | null = null;
    let foundIn: string | null = nearestRel;
    for (const pkg of loadedAncestors) {
      if (Object.hasOwn(pkg.deps, name)) {
        installed = pkg.deps[name];
        foundIn = pkg.relPath;
        break;
      }
    }

    if (installed === null && workspacePkgs.length > 0) {
      let firstMatch: { installed: string; relPath: string } | null = null;
      for (const pkg of workspacePkgs) {
        if (!Object.hasOwn(pkg.deps, name)) continue;
        const spec = pkg.deps[name];
        if (!firstMatch) firstMatch = { installed: spec, relPath: pkg.relPath };
        if (satisfiesVersionRange(spec, required)) {
          installed = spec;
          foundIn = pkg.relPath;
          break;
        }
      }
      if (installed === null && firstMatch) {
        installed = firstMatch.installed;
        foundIn = firstMatch.relPath;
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
