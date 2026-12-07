import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  isFileRepoUrl,
  isForkedFile,
  isLocalRepoPath,
  matchesPatterns,
  pathsOverlap,
  walkFilteredFiles,
} from "./files.mjs";
import {
  getGitVersion,
  getHeadCommit,
  getSourceCacheLockKey,
  isGitRepo,
  resolveSourceRepo,
  withCacheLocks,
} from "./git.mjs";
import { listLinks } from "./links.mjs";
import { readManifest } from "./manifest.mjs";
import { hasConflictMarkers, hashCanonicalBuffer } from "./provenance.mjs";
import {
  assertNoManifestOverlaps,
  inspectLocalCheckoutState,
  resolveMountNames,
  withReadableSourceDir,
} from "./sync-helpers.mjs";

/**
 * Read-only audit of all mounts. Returns structured drift status for CI and AI agents.
 */
export function checkMounts(
  cwd,
  { mountName = null, fetchRemote = false, fromLocal = false, localOverride = null, skipOverlapCheck = false } = {},
) {
  const manifest = readManifest(cwd);
  if (!skipOverlapCheck) {
    assertNoManifestOverlaps(manifest);
  }
  const names = resolveMountNames(manifest, mountName);
  const report = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    assertNoSymlinkSegments(cwd, dstRoot, "mount.to");
    const lockedFiles = mount.files ?? {};
    for (const rel of Object.keys(lockedFiles)) {
      const trackedDst = assertSafeSubpath(dstRoot, rel, "mount.files entry");
      assertNoSymlinkSegments(cwd, trackedDst, "mount.files entry");
    }

    const localModified = [];
    const localAdded = [];
    const localMissing = [];
    const localForked = [];
    const localConflicted = [];
    const upstreamChanged = [];
    const upstreamAdded = [];
    const upstreamDeleted = [];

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
    let upstreamCommit = null;
    let resolvedVia = null;
    let sourceNote = null;
    let sourceError = null;

    try {
      const cacheLockKey = getSourceCacheLockKey(cwd, mount, { mountName: name, localOverride });
      withCacheLocks([cacheLockKey], () => {
        const resolved = resolveSourceRepo(cwd, mount, {
          mountName: name,
          fetchRemote,
          localOverride,
        });
        resolvedVia = resolved.resolvedVia;
        withReadableSourceDir(
          resolved.dir,
          mount,
          { isLocalCheckout: resolved.isLocalCheckout, fromLocal },
          (readRepoDir, note) => {
            sourceNote = note;
            const srcRoot = assertSafeSubpath(readRepoDir, mount.from, "mount.from", { allowRoot: true });
            assertNoSymlinkSegments(readRepoDir, srcRoot, "mount.from");
            if (fs.existsSync(srcRoot) && fs.lstatSync(srcRoot).isDirectory()) {
              sourceAvailable = true;
              upstreamCommit = getHeadCommit(readRepoDir);
              const upFiles = walkFilteredFiles(srcRoot, mount);
              const upSet = new Set(upFiles);
              for (const rel of upFiles) {
                const upHash = hashCanonicalBuffer(fs.readFileSync(path.join(srcRoot, rel)), rel, { stripHeader });
                if (!Object.hasOwn(lockedFiles, rel)) upstreamAdded.push(rel);
                else if (upHash !== lockedFiles[rel]) upstreamChanged.push(rel);
              }
              for (const rel of Object.keys(lockedFiles)) {
                if (!matchesPatterns(rel, mount.include, mount.exclude)) continue;
                if (!upSet.has(rel)) upstreamDeleted.push(rel);
              }
            } else {
              sourceError = `Source folder does not exist or is not a directory: ${srcRoot}`;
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

    let state = "in-sync";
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
    });
  }

  return report;
}

/**
 * Full environment, multi-machine link, and repository health check.
 */
export function doctorMounts(cwd, { fetchRemote = false } = {}) {
  const warnings = [];
  const errors = [];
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
  const mounts = [];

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

    let check;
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

    let localCheckoutWarning = null;
    try {
      const resolved = resolveSourceRepo(cwd, mount, { mountName: name, fetchRemote: false });
      if (resolved.isLocalCheckout && isGitRepo(resolved.dir)) {
        const st = inspectLocalCheckoutState(resolved.dir, mount);
        if (!st.onExpectedRef) {
          localCheckoutWarning = `Local upstream checkout is on branch "${st.currentBranch}" (mount tracks "${mount.ref || "main"}").`;
          warnings.push(`Mount "${name}": ${localCheckoutWarning}`);
        } else if (st.dirtyInFrom.length > 0) {
          localCheckoutWarning = `Local upstream checkout has ${st.dirtyInFrom.length} uncommitted file(s) in "${mount.from}".`;
          warnings.push(`Mount "${name}": ${localCheckoutWarning}`);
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
    mounts,
    warnings,
    errors,
  };
}
