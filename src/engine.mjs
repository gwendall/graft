import fs from "node:fs";
import path from "node:path";
import {
  assertSafeSubpath,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.mjs";
import {
  getFileAtCommit,
  getHeadCommit,
  resolveSourceRepo,
  runGit,
  threeWayMerge,
} from "./git.mjs";
import { readManifest, writeManifest } from "./manifest.mjs";
import {
  hashCanonicalBuffer,
  isBinaryBuffer,
  stampProvenanceHeader,
  stripProvenanceHeader,
} from "./provenance.mjs";

function readCanonicalText(buf, relPath) {
  return stripProvenanceHeader(buf.toString("utf8"), relPath);
}

function formatForDest(buf, relPath, mount, commit) {
  if (mount.header === false || isBinaryBuffer(buf)) return buf;
  const sourceRelPath = `${mount.from.replace(/\/+$/, "")}/${relPath}`;
  const stamped = stampProvenanceHeader(buf.toString("utf8"), relPath, {
    repo: mount.repo,
    sourceRelPath,
    commit,
  });
  return Buffer.from(stamped, "utf8");
}

function resolveMountNames(manifest, name) {
  const names = Object.keys(manifest.mounts);
  if (name) {
    if (!manifest.mounts[name]) {
      throw new Error(`Mount "${name}" not found in graft.json. Available: ${names.join(", ") || "(none)"}`);
    }
    return [name];
  }
  return names;
}

/**
 * Registers a new source mount in `graft.json` and immediately pulls it.
 */
export function addMount(cwd, opts) {
  const { name, repo, local, from, to, ref = "main", include, exclude, header = true } = opts;
  if (!name || !from || !to || (!repo && !local)) {
    throw new Error("addMount requires name, from, to, and repo (or local)");
  }
  assertSafeSubpath(cwd, to, "mount.to");
  if (path.isAbsolute(from) || from.includes("\0") || from.split(/[\\/]/).includes("..")) {
    throw new Error(`Unsafe mount.from "${from}": must be a relative path inside the source repository.`);
  }
  const cleanFrom = from.replace(/\/+$/g, "");
  const cleanTo = to.replace(/\/+$/g, "");
  const manifest = readManifest(cwd);
  manifest.mounts[name] = {
    repo: repo || path.basename(path.resolve(cwd, local)),
    ...(local ? { local } : {}),
    from: cleanFrom,
    to: cleanTo,
    ref,
    ...(include && include.length > 0 ? { include } : {}),
    ...(exclude && exclude.length > 0 ? { exclude } : {}),
    header,
    files: manifest.mounts[name]?.files ?? {},
  };
  writeManifest(cwd, manifest);
  return pullMount(cwd, name, { fetchRemote: true });
}

/**
 * Pulls upstream files for one or all mounts with safe 3-way merge when both sides changed.
 */
export function pullMount(cwd, mountName, { fetchRemote = true, force = false } = {}) {
  const manifest = readManifest(cwd);
  const names = resolveMountNames(manifest, mountName);
  const results = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const { dir: srcRepoDir } = resolveSourceRepo(cwd, mount, { fetchRemote });
    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from");
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");

    if (!fs.existsSync(srcRoot)) {
      throw new Error(`Source folder does not exist for mount "${name}": ${srcRoot}`);
    }

    const upstreamCommit = getHeadCommit(srcRepoDir) || "local";
    const prevCommit = mount.commit ?? null;
    const prevFiles = mount.files ?? {};
    const upstreamRelFiles = walkFilteredFiles(srcRoot, mount);
    const upstreamSet = new Set(upstreamRelFiles);

    const updated = [];
    const merged = [];
    const conflicts = [];
    const keptLocal = [];
    const removed = [];
    const nextFiles = {};

    for (const rel of upstreamRelFiles) {
      const srcPath = path.join(srcRoot, rel);
      const dstPath = path.join(dstRoot, rel);
      const srcMode = fs.statSync(srcPath).mode;
      const upBuf = fs.readFileSync(srcPath);
      const upHash = hashCanonicalBuffer(upBuf, rel);
      const lockedHash = prevFiles[rel] ?? null;

      if (!fs.existsSync(dstPath)) {
        writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
        nextFiles[rel] = upHash;
        updated.push(rel);
        continue;
      }

      const localBuf = fs.readFileSync(dstPath);
      const localHash = hashCanonicalBuffer(localBuf, rel);

      if (localHash === upHash) {
        // Content identical; re-stamp header if commit changed
        if (prevCommit !== upstreamCommit && mount.header !== false && !isBinaryBuffer(upBuf)) {
          writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
        }
        nextFiles[rel] = upHash;
        continue;
      }

      const localDirty = lockedHash !== null && localHash !== lockedHash;
      const upstreamChanged = lockedHash === null || upHash !== lockedHash;

      if (!localDirty || force) {
        writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
        nextFiles[rel] = upHash;
        updated.push(rel);
        continue;
      }

      if (!upstreamChanged) {
        // Only local changed: preserve local edits untouched!
        nextFiles[rel] = lockedHash;
        keptLocal.push(rel);
        continue;
      }

      // Both local and upstream changed: attempt real 3-way merge using git merge-file
      if (isBinaryBuffer(upBuf) || isBinaryBuffer(localBuf)) {
        conflicts.push(rel);
        nextFiles[rel] = lockedHash;
        continue;
      }

      const baseBuf = getFileAtCommit(srcRepoDir, prevCommit, `${mount.from}/${rel}`);
      const baseText = baseBuf ? readCanonicalText(baseBuf, rel) : "";
      const oursText = readCanonicalText(localBuf, rel);
      const theirsText = readCanonicalText(upBuf, rel);

      const m = threeWayMerge(baseText, oursText, theirsText, {
        ours: `local:${mount.to}/${rel}`,
        base: `base@${(prevCommit || "none").slice(0, 8)}`,
        theirs: `upstream@${upstreamCommit.slice(0, 8)}`,
      });

      writeFileAtomic(dstPath, formatForDest(Buffer.from(m.content, "utf8"), rel, mount, upstreamCommit));
      // Keep base hash at upHash once merged so `graft push` knows the delta vs new upstream
      nextFiles[rel] = upHash;
      if (m.conflict) {
        conflicts.push(rel);
      } else {
        merged.push(rel);
      }
    }

    // Handle files deleted upstream
    for (const rel of Object.keys(prevFiles)) {
      if (upstreamSet.has(rel)) continue;
      const dstPath = path.join(dstRoot, rel);
      if (!fs.existsSync(dstPath)) {
        removed.push(rel);
        continue;
      }
      const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel);
      if (localHash === prevFiles[rel] || force) {
        fs.unlinkSync(dstPath);
        removeEmptyParents(path.dirname(dstPath), dstRoot);
        removed.push(rel);
      } else {
        // Locally modified file that was deleted upstream: never silently destroy!
        keptLocal.push(rel);
        nextFiles[rel] = prevFiles[rel];
      }
    }

    mount.commit = upstreamCommit;
    mount.files = nextFiles;
    results.push({
      name,
      commit: upstreamCommit,
      updated,
      merged,
      conflicts,
      keptLocal,
      removed,
    });
  }

  writeManifest(cwd, manifest);
  return results;
}

/**
 * Pushes local edits made inside a grafted folder cleanly back to the upstream source repo
 * (stripping provenance headers automatically so upstream stays spotless).
 */
export function pushMount(cwd, mountName, { branch = null, commitMessage = null, dryRun = false } = {}) {
  const manifest = readManifest(cwd);
  const names = resolveMountNames(manifest, mountName);
  const results = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const { dir: srcRepoDir, isLocalCheckout } = resolveSourceRepo(cwd, mount, { fetchRemote: false });
    if (!isLocalCheckout) {
      throw new Error(
        `Mount "${name}" has no local checkout configured. Set "local" in graft.json to push changes upstream.`,
      );
    }

    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from");
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    const lockedFiles = mount.files ?? {};
    const localRelFiles = walkFilteredFiles(dstRoot, mount);
    const localSet = new Set(localRelFiles);

    const modified = [];
    const added = [];
    const deleted = [];

    for (const rel of localRelFiles) {
      const dstPath = path.join(dstRoot, rel);
      const localBuf = fs.readFileSync(dstPath);
      const localHash = hashCanonicalBuffer(localBuf, rel);
      const lockedHash = lockedFiles[rel];
      if (!lockedHash) {
        added.push({ rel, buf: localBuf, hash: localHash });
      } else if (localHash !== lockedHash) {
        modified.push({ rel, buf: localBuf, hash: localHash });
      }
    }

    for (const rel of Object.keys(lockedFiles)) {
      if (!localSet.has(rel)) {
        deleted.push(rel);
      }
    }

    if (modified.length === 0 && added.length === 0 && deleted.length === 0) {
      results.push({ name, pushed: [], added: [], deleted: [], branch: null, commit: mount.commit ?? null });
      continue;
    }

    if (dryRun) {
      results.push({
        name,
        dryRun: true,
        pushed: modified.map((x) => x.rel),
        added: added.map((x) => x.rel),
        deleted,
        branch,
        commit: null,
      });
      continue;
    }

    if (branch) {
      runGit(["checkout", "-B", branch], srcRepoDir);
    }

    for (const item of [...modified, ...added]) {
      const targetPath = path.join(srcRoot, item.rel);
      const srcMode = fs.statSync(path.join(dstRoot, item.rel)).mode;
      const cleanBuf = isBinaryBuffer(item.buf)
        ? item.buf
        : Buffer.from(readCanonicalText(item.buf, item.rel), "utf8");
      writeFileAtomic(targetPath, cleanBuf, { mode: srcMode });
    }

    for (const rel of deleted) {
      const targetPath = path.join(srcRoot, rel);
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        removeEmptyParents(path.dirname(targetPath), srcRoot);
      }
    }

    let nextCommit = getHeadCommit(srcRepoDir) || "local";
    if (commitMessage) {
      runGit(["add", "--", mount.from], srcRepoDir);
      runGit(["commit", "-m", commitMessage], srcRepoDir);
      nextCommit = getHeadCommit(srcRepoDir) || nextCommit;
    }

    // Re-lock local files and re-stamp headers with new commit if committed
    const nextLocked = { ...lockedFiles };
    for (const item of [...modified, ...added]) {
      nextLocked[item.rel] = item.hash;
      if (commitMessage && mount.header !== false && !isBinaryBuffer(item.buf)) {
        const dstPath = path.join(dstRoot, item.rel);
        const cleanText = readCanonicalText(item.buf, item.rel);
        writeFileAtomic(dstPath, formatForDest(Buffer.from(cleanText, "utf8"), item.rel, mount, nextCommit));
      }
    }
    for (const rel of deleted) {
      delete nextLocked[rel];
    }

    mount.commit = nextCommit;
    mount.files = nextLocked;
    results.push({
      name,
      pushed: modified.map((x) => x.rel),
      added: added.map((x) => x.rel),
      deleted,
      branch,
      commit: nextCommit,
    });
  }

  if (!dryRun) {
    writeManifest(cwd, manifest);
  }
  return results;
}

/**
 * Read-only audit of all mounts. Returns structured drift status for CI and AI agents.
 */
export function checkMounts(cwd, { mountName = null, fetchRemote = false } = {}) {
  const manifest = readManifest(cwd);
  const names = resolveMountNames(manifest, mountName);
  const report = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const dstRoot = path.resolve(cwd, mount.to);
    const lockedFiles = mount.files ?? {};

    const localModified = [];
    const localAdded = [];
    const localMissing = [];
    const upstreamChanged = [];
    const upstreamAdded = [];
    const upstreamDeleted = [];

    const localRelFiles = walkFilteredFiles(dstRoot, mount);
    const localSet = new Set(localRelFiles);

    for (const rel of localRelFiles) {
      const hash = hashCanonicalBuffer(fs.readFileSync(path.join(dstRoot, rel)), rel);
      if (!lockedFiles[rel]) {
        localAdded.push(rel);
      } else if (hash !== lockedFiles[rel]) {
        localModified.push(rel);
      }
    }
    for (const rel of Object.keys(lockedFiles)) {
      if (!localSet.has(rel)) localMissing.push(rel);
    }

    let sourceAvailable = false;
    let upstreamCommit = null;
    try {
      const { dir: srcRepoDir } = resolveSourceRepo(cwd, mount, { fetchRemote });
      const srcRoot = path.join(srcRepoDir, mount.from);
      if (fs.existsSync(srcRoot)) {
        sourceAvailable = true;
        upstreamCommit = getHeadCommit(srcRepoDir);
        const upFiles = walkFilteredFiles(srcRoot, mount);
        const upSet = new Set(upFiles);
        for (const rel of upFiles) {
          const upHash = hashCanonicalBuffer(fs.readFileSync(path.join(srcRoot, rel)), rel);
          if (!lockedFiles[rel]) upstreamAdded.push(rel);
          else if (upHash !== lockedFiles[rel]) upstreamChanged.push(rel);
        }
        for (const rel of Object.keys(lockedFiles)) {
          if (!upSet.has(rel)) upstreamDeleted.push(rel);
        }
      }
    } catch {
      sourceAvailable = false;
    }

    const hasLocal = localModified.length > 0 || localAdded.length > 0 || localMissing.length > 0;
    const hasUpstream = upstreamChanged.length > 0 || upstreamAdded.length > 0 || upstreamDeleted.length > 0;

    let state = "in-sync";
    if (!sourceAvailable && hasLocal) state = "local-edits";
    else if (hasLocal && hasUpstream) state = "diverged";
    else if (hasLocal) state = "local-edits";
    else if (hasUpstream) state = "behind";

    report.push({
      name,
      state,
      repo: mount.repo,
      from: mount.from,
      to: mount.to,
      lockedCommit: mount.commit ?? null,
      upstreamCommit,
      sourceAvailable,
      localModified,
      localAdded,
      localMissing,
      upstreamChanged,
      upstreamAdded,
      upstreamDeleted,
    });
  }

  return report;
}
