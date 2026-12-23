import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatBytes, inspectCache } from "./cache.js";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  isFileRepoUrl,
  isForkedFile,
  isLocalRepoPath,
  matchesPatterns,
  pathsOverlap,
  walkFilteredFiles,
} from "./files.js";
import {
  getGitVersion,
  getSourceCacheLockKey,
  isCommitSha,
  isGitRepo,
  readGitTreeSnapshot,
  resolveSourceRepo,
  runGit,
  withCacheLocks,
  withGraftSession,
} from "./git.js";
import { listLinks } from "./links.js";
import { readManifest } from "./manifest.js";
import { hasConflictMarkers, hashCanonicalBuffer } from "./provenance.js";
import { checkPeerDependencies, readSourceManifestFromSource } from "./source-manifest.js";
import {
  assertNoManifestOverlaps,
  inspectLocalCheckoutState,
  resolveMountNames,
  withReadableSource,
} from "./sync-helpers.js";
import { auditGitHubRepo, auditWorkflows, scanFleet } from "./workflows.js";
import type {
  CheckMountReport,
  CheckMountState,
  DoctorReport,
  GraftSourceManifest,
  PeerDependencyCheckResult,
} from "./types.js";

/**
 * Read-only audit of all mounts. Returns structured drift status for CI and AI agents.
 */
export function checkMounts(
  cwd: string,
  {
    mountName = null,
    fetchRemote = false,
    fromLocal = false,
    localOverride = null,
    skipOverlapCheck = false,
  }: {
    mountName?: string | null;
    fetchRemote?: boolean;
    fromLocal?: boolean;
    localOverride?: string | null;
    skipOverlapCheck?: boolean;
  } = {},
): CheckMountReport[] {
  return withGraftSession(() => {
    const manifest = readManifest(cwd);
    if (!skipOverlapCheck) {
      assertNoManifestOverlaps(manifest);
    }
    const names = resolveMountNames(manifest, mountName);
    const report: CheckMountReport[] = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    assertNoSymlinkSegments(cwd, dstRoot, "mount.to");
    const lockedFiles = mount.files ?? {};
    for (const rel of Object.keys(lockedFiles)) {
      const trackedDst = assertSafeSubpath(dstRoot, rel, "mount.files entry");
      assertNoSymlinkSegments(cwd, trackedDst, "mount.files entry");
    }

    const localModified: string[] = [];
    const localAdded: string[] = [];
    const localMissing: string[] = [];
    const localForked: string[] = [];
    const localConflicted: string[] = [];
    const upstreamChanged: string[] = [];
    const upstreamAdded: string[] = [];
    const upstreamDeleted: string[] = [];

    const stripHeader = mount.header !== false;
    const dstExists = fs.existsSync(dstRoot);
    const dstIsDir = dstExists && fs.lstatSync(dstRoot).isDirectory();
    const localRelFiles = dstIsDir ? walkFilteredFiles(dstRoot, mount) : [];
    const localSet = new Set(localRelFiles);

    for (const rel of localRelFiles) {
      const buf = fs.readFileSync(path.join(dstRoot, rel));
      if (hasConflictMarkers(buf, rel)) {
        localConflicted.push(rel);
      }
      const hash = hashCanonicalBuffer(buf, rel, { stripHeader });
      const forked = isForkedFile(rel, mount);
      if (!Object.hasOwn(lockedFiles, rel)) {
        if (forked) localForked.push(rel);
        else localAdded.push(rel);
      } else if (hash !== lockedFiles[rel]) {
        if (forked) localForked.push(rel);
        else localModified.push(rel);
      }
    }
    for (const rel of Object.keys(lockedFiles)) {
      if (!matchesPatterns(rel, mount.include, mount.exclude)) continue;
      if (!localSet.has(rel)) {
        if (isForkedFile(rel, mount)) localForked.push(rel);
        else localMissing.push(rel);
      }
    }

    let sourceAvailable = false;
    let upstreamCommit: string | null = null;
    let resolvedVia: string | null = null;
    let sourceNote: string | null = null;
    let sourceError: string | null = null;
    let sourceManifest: GraftSourceManifest | null = null;
    let peerDependencies: PeerDependencyCheckResult[] = [];

    try {
      const cacheLockKey = getSourceCacheLockKey(cwd, mount, { mountName: name, localOverride });
      withCacheLocks([cacheLockKey], () => {
        const resolved = resolveSourceRepo(cwd, mount, {
          mountName: name,
          fetchRemote,
          fromLocal,
          localOverride,
        });
        resolvedVia = resolved.resolvedVia;
        withReadableSource(
          resolved.dir,
          mount,
          { isLocalCheckout: resolved.isLocalCheckout, fromLocal, preload: "none" },
          (source, note) => {
            sourceNote = note;
            if (source.exists) {
              sourceAvailable = true;
              upstreamCommit = source.commit;
              sourceManifest = readSourceManifestFromSource(source);
              if (sourceManifest?.peerDependencies) {
                peerDependencies = checkPeerDependencies(cwd, mount.to, sourceManifest.peerDependencies, {
                  peerDepsFrom: mount.peerDepsFrom,
                });
              }
              const upFiles = source.files;
              const upSet = new Set(upFiles);

              // Fast-path: when upstream is a Git tree and `mount.commit` is available in the repo,
              // compare Merkle tree OID / per-file blob OIDs before fetching or hashing blobs!
              let filesToHash: string[] | null = null;
              if (source.isGitTree && source.commit && mount.commit && isCommitSha(mount.commit)) {
                if (source.commit === mount.commit) {
                  filesToHash = upFiles.filter((rel) => !Object.hasOwn(lockedFiles, rel));
                } else {
                  const cleanFrom = mount.from.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/g, "") || ".";
                  const treeSpec = cleanFrom === "." ? `${mount.commit}^{tree}` : `${mount.commit}:${cleanFrom}^{tree}`;
                  const lockedTreeOid = runGit(["rev-parse", "--verify", treeSpec], resolved.dir, { allowFailure: true });
                  if (lockedTreeOid) {
                    if (source.treeOid && lockedTreeOid === source.treeOid) {
                      filesToHash = upFiles.filter((rel) => !Object.hasOwn(lockedFiles, rel));
                    } else if (source.getBlobOid) {
                      const lockedSnap = readGitTreeSnapshot(resolved.dir, mount.commit, mount.from, {
                        include: mount.include,
                        exclude: mount.exclude,
                        preload: "none",
                      });
                      filesToHash = upFiles.filter((rel) => {
                        if (!Object.hasOwn(lockedFiles, rel)) return true;
                        const upOid = source.getBlobOid?.(rel);
                        const lockedOid = lockedSnap.getBlobOid?.(rel);
                        return !upOid || !lockedOid || upOid !== lockedOid;
                      });
                    }
                  }
                }
              }

              const toInspect = filesToHash ?? upFiles;
              if (toInspect.length > 0) {
                source.prefetch(toInspect);
              }
              for (const rel of toInspect) {
                if (!Object.hasOwn(lockedFiles, rel)) {
                  upstreamAdded.push(rel);
                } else {
                  const upHash = hashCanonicalBuffer(source.readFile(rel), rel, { stripHeader });
                  if (upHash !== lockedFiles[rel]) upstreamChanged.push(rel);
                }
              }
              for (const rel of Object.keys(lockedFiles)) {
                if (!matchesPatterns(rel, mount.include, mount.exclude)) continue;
                if (!upSet.has(rel)) upstreamDeleted.push(rel);
              }
            } else {
              sourceError = `Source folder does not exist or is not a directory: ${source.srcLabel}`;
            }
          },
        );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Explicit user overrides, security errors, and corrupt local/global link configs must fail loudly!
      if (
        localOverride ||
        msg.includes("Environment variable GRAFT_LOCAL_") ||
        msg.startsWith("Unsafe ") ||
        msg.startsWith("Failed to parse ") ||
        msg.startsWith("Invalid ") ||
        msg.startsWith("Unsupported ")
      ) {
        throw err;
      }
      sourceAvailable = false;
      sourceError = msg;
    }

    const hasLocal = localModified.length > 0 || localAdded.length > 0 || localMissing.length > 0;
    const hasUpstream = upstreamChanged.length > 0 || upstreamAdded.length > 0 || upstreamDeleted.length > 0;
    const uninitialized = !mount.commit || (dstExists && !dstIsDir) || (Object.keys(lockedFiles).length > 0 && !dstIsDir);

    let state: CheckMountState = "in-sync";
    if (localConflicted.length > 0) state = "conflicted";
    else if (uninitialized) state = "broken";
    else if (fetchRemote && !sourceAvailable) state = "source-error";
    else if (!sourceAvailable && hasLocal) state = "local-edits";
    else if (hasLocal && hasUpstream) state = "diverged";
    else if (hasLocal) state = "local-edits";
    else if (hasUpstream) state = "behind";

    report.push({
      name,
      state,
      repo: mount.repo,
      from: mount.from,
      to: mount.to,
      ref: mount.ref ?? "main",
      lockedCommit: mount.commit ?? null,
      upstreamCommit,
      sourceAvailable,
      resolvedVia,
      sourceNote,
      sourceError,
      localConflicted,
      localModified,
      localAdded,
      localMissing,
      localForked,
      upstreamChanged,
      upstreamAdded,
      upstreamDeleted,
      ...(sourceManifest ? { sourceManifest } : {}),
      ...(peerDependencies.length > 0 ? { peerDependencies } : {}),
    });
  }

    return report;
  });
}

/**
 * Full environment, multi-machine link, and repository health check.
 */
export function doctorMounts(
  cwd: string,
  { fetchRemote = false, github = false }: { fetchRemote?: boolean; github?: boolean } = {},
): DoctorReport {
  return withGraftSession(() => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const groupedCheckoutWarnings = new Map<string, { repo: string; warning: string; mounts: string[] }>();
  const gitVersion = getGitVersion();
  if (!gitVersion) {
    errors.push("Git is not installed or not on PATH.");
  }

  const links = listLinks({ cwd });
  for (const item of links.machine) {
    if (!item.exists) {
      warnings.push(
        `Machine link "${item.repo}" points to missing path "${item.path}". Run \`graft unlink ${item.repo}\` or re-link it.`,
      );
    }
  }
  for (const item of links.projectLocal) {
    if (!item.exists) {
      warnings.push(
        `Project-local link "${item.mount}" points to missing path "${item.path}".`,
      );
    }
  }

  const manifest = readManifest(cwd);
  const mountNames = Object.keys(manifest.mounts);
  const mounts: DoctorReport["mounts"] = [];

  for (let i = 0; i < mountNames.length; i++) {
    const name = mountNames[i];
    const mount = manifest.mounts[name];
    for (let j = i + 1; j < mountNames.length; j++) {
      const other = manifest.mounts[mountNames[j]];
      if (pathsOverlap(mount.to, other.to)) {
        errors.push(`Mounts "${name}" ("${mount.to}") and "${mountNames[j]}" ("${other.to}") have overlapping destination paths.`);
      }
    }
    if (mount.local) {
      warnings.push(
        `Mount "${name}" has a machine-specific "local" field in graft.json ("${mount.local}"). Consider removing it and using \`graft link ${name} <path>\` so graft.json stays portable across teammates.`,
      );
    }
    if (mount.repo && (isLocalRepoPath(mount.repo) || isFileRepoUrl(mount.repo))) {
      warnings.push(
        `Mount "${name}" has a machine-specific local path or file:// URL in "repo" ("${mount.repo}"). Use a portable repo slug and \`graft link ${name} <path>\` instead.`,
      );
    }

    let check: CheckMountReport;
    try {
      [check] = checkMounts(cwd, { mountName: name, fetchRemote, skipOverlapCheck: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Mount "${name}": ${msg}`);
      mounts.push({
        name,
        state: "broken",
        repo: mount.repo,
        from: mount.from,
        to: mount.to,
        ref: mount.ref ?? "main",
        lockedCommit: mount.commit ?? null,
        upstreamCommit: null,
        sourceAvailable: false,
        resolvedVia: null,
        sourceNote: null,
        sourceError: msg,
        localConflicted: [],
        localModified: [],
        localAdded: [],
        localMissing: [],
        localForked: [],
        upstreamChanged: [],
        upstreamAdded: [],
        upstreamDeleted: [],
        localCheckoutWarning: null,
      });
      continue;
    }
    if (check.state === "broken") {
      errors.push(
        `Mount "${name}" is broken/uninitialized (${check.sourceError || `missing destination "${mount.to}" or commit lock`}).`,
      );
    } else if (check.state === "conflicted") {
      errors.push(
        `Mount "${name}" has unresolved conflict markers in: ${check.localConflicted.join(", ")}.`,
      );
    } else if (check.state === "source-error") {
      errors.push(`Mount "${name}" failed to fetch upstream source: ${check.sourceError}`);
    }
    for (const dep of check.peerDependencies ?? []) {
      if (dep.status === "missing") {
        warnings.push(
          `Mount "${name}": missing peerDependency "${dep.name}" (${dep.required})${dep.packageJson ? ` in ${dep.packageJson}` : ""}.`,
        );
      } else if (dep.status === "incompatible") {
        warnings.push(
          `Mount "${name}": peerDependency "${dep.name}" is ${dep.installed}, but upstream requires ${dep.required}${dep.packageJson ? ` in ${dep.packageJson}` : ""}.`,
        );
      }
    }
    if (check.sourceManifest?.nativeRebuild) {
      warnings.push(
        `Mount "${name}": upstream declares nativeRebuild=true (native rebuild required when native modules change).`,
      );
    }

    let localCheckoutWarning: string | null = null;
    try {
      const resolved = resolveSourceRepo(cwd, mount, { mountName: name, fetchRemote: false });
      if (resolved.isLocalCheckout && isGitRepo(resolved.dir)) {
        const st = inspectLocalCheckoutState(resolved.dir, mount);
        let groupable = false;
        if (st.originAheadOfLocal) {
          localCheckoutWarning = `Local upstream "${st.refBranch}" is behind "origin/${st.refBranch}" (graft reads latest "origin/${st.refBranch}").`;
          groupable = true;
        } else if (st.originDivergedFromLocal) {
          localCheckoutWarning = `Local upstream "${st.refBranch}" and "origin/${st.refBranch}" have diverged.`;
          groupable = true;
        } else if (!st.onExpectedRef) {
          localCheckoutWarning = `Local upstream checkout is on branch "${st.currentBranch}" (mount tracks "${mount.ref || "main"}").`;
          groupable = true;
        } else if (st.dirtyInFrom.length > 0) {
          localCheckoutWarning = `Local upstream checkout has ${st.dirtyInFrom.length} uncommitted file(s) in "${mount.from}".`;
          warnings.push(`Mount "${name}": ${localCheckoutWarning}`);
        }
        if (groupable && localCheckoutWarning) {
          const gKey = `${path.resolve(resolved.dir)}::${localCheckoutWarning}`;
          const existing = groupedCheckoutWarnings.get(gKey);
          if (existing) {
            existing.mounts.push(name);
          } else {
            groupedCheckoutWarnings.set(gKey, {
              repo: mount.repo || resolved.dir,
              warning: localCheckoutWarning,
              mounts: [name],
            });
          }
        }
      }
    } catch {
      warnings.push(`Mount "${name}": upstream source "${mount.repo}" is currently unreachable offline.`);
    }

    mounts.push({
      ...check,
      localCheckoutWarning,
    });
  }

  for (const group of groupedCheckoutWarnings.values()) {
    if (group.mounts.length === 1) {
      warnings.push(`Mount "${group.mounts[0]}": ${group.warning}`);
    } else {
      warnings.push(`Mounts (${group.mounts.length}) on "${group.repo}": ${group.warning}`);
    }
  }

  const cacheInfo = inspectCache({ fast: true });
  if (cacheInfo.staleLocks.length > 0) {
    warnings.push(
      `Found ${cacheInfo.staleLocks.length} stale cache lock(s) in "${cacheInfo.locksDir}". Run \`graft cache clean\` to remove them.`,
    );
  }
  if (cacheInfo.legacyCount > 0) {
    warnings.push(
      `Remote cache at "${cacheInfo.root}" has ${cacheInfo.legacyCount} legacy full-checkout clone(s) (at least ${formatBytes(cacheInfo.totalBytes)}). Run \`graft cache clean\` to switch to lightweight bare blobless clones.`,
    );
  }

  const workflows = auditWorkflows(cwd);
  for (const wfFinding of workflows.findings) {
    if (wfFinding.severity === "warning") {
      warnings.push(wfFinding.message);
    }
  }

  const githubAudit = github ? auditGitHubRepo(cwd, workflows, mounts) : undefined;
  if (githubAudit) {
    if (!githubAudit.available && githubAudit.error) {
      warnings.push(`GitHub audit skipped: ${githubAudit.error}`);
    }
    for (const ghFinding of githubAudit.findings) {
      if (ghFinding.severity === "warning") {
        warnings.push(ghFinding.message);
      }
    }
  }

  return {
    ok: errors.length === 0,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      git: gitVersion,
      hostname: os.hostname(),
    },
    links,
    cache: {
      root: cacheInfo.root,
      repoCount: cacheInfo.repos.length,
      totalBytes: cacheInfo.totalBytes,
      legacyCount: cacheInfo.legacyCount,
      staleLockCount: cacheInfo.staleLocks.length,
    },
    mounts,
    workflows,
    ...(githubAudit ? { github: githubAudit } : {}),
    warnings,
    errors,
  };
  });
}

/**
 * Scans a workspace root (e.g. `~/code`) for all repos with `graft.json` and runs a consolidated `doctorMounts` pass.
 */
export function scanFleetDoctor(
  rootDir: string,
  opts: { maxDepth?: number; fetchRemote?: boolean; github?: boolean } = {},
) {
  return scanFleet(rootDir, doctorMounts, opts);
}
