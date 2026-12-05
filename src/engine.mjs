import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeSubpath,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.mjs";
import {
  detectDefaultBranch,
  detectRepoSlug,
  ensureCommitAvailable,
  fetchRemoteBranchIfExists,
  formatPrUrl,
  getCurrentBranch,
  getFileAtCommit,
  getGitVersion,
  getHeadCommit,
  getRemoteUrl,
  getRepoDirtyFiles,
  hasRemote,
  isGitRepo,
  resolveRefCommit,
  resolveSourceRepo,
  runGit,
  threeWayMerge,
  withTempWorktree,
} from "./git.mjs";
import {
  listLinks,
  readRepoLocalLinks,
  removeRepoLocalLink,
  setRepoLocalLink,
  writeRepoLocalLinks,
} from "./links.mjs";
import { manifestPath, readManifest, writeManifest } from "./manifest.mjs";
import {
  hasConflictMarkers,
  hashCanonicalBuffer,
  isBinaryBuffer,
  stampProvenanceHeader,
  stripProvenanceHeader,
} from "./provenance.mjs";

function readCanonicalText(buf, relPath) {
  return stripProvenanceHeader(buf.toString("utf8"), relPath);
}

function joinSourceRelPath(mountFrom, relPath) {
  const clean = mountFrom.replace(/\/+$/, "");
  if (!clean || clean === ".") return relPath;
  return `${clean}/${relPath}`;
}

function formatForDest(buf, relPath, mount, commit) {
  if (mount.header === false || isBinaryBuffer(buf)) return buf;
  const sourceRelPath = joinSourceRelPath(mount.from, relPath);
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

function normalizePosixRel(p) {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/g, "");
  if (norm === "." || norm === "./") return ".";
  return norm.replace(/^\.\//, "");
}

function pathsOverlap(a, b) {
  const na = normalizePosixRel(a);
  const nb = normalizePosixRel(b);
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function assertNoMountOverlap(manifest, name, cleanTo) {
  for (const [otherName, otherMount] of Object.entries(manifest.mounts)) {
    if (otherName === name) continue;
    if (pathsOverlap(cleanTo, otherMount.to)) {
      throw new Error(
        `Destination "${cleanTo}" overlaps existing mount "${otherName}" ("${otherMount.to}"). Choose a non-overlapping --to directory.`,
      );
    }
  }
}

/**
 * Checks whether a local Git checkout is cleanly positioned on `mount.ref`
 * (no branch mismatch and no uncommitted edits in `mount.from`).
 */
function inspectLocalCheckoutState(srcRepoDir, mount) {
  const ref = mount.ref || "main";
  const headCommit = getHeadCommit(srcRepoDir);
  const currentBranch = getCurrentBranch(srcRepoDir);
  const subPath = mount.from === "." ? undefined : mount.from;
  const dirtyInFrom = getRepoDirtyFiles(srcRepoDir, subPath);
  const refCommit = resolveRefCommit(srcRepoDir, ref);
  const originRefCommit = resolveRefCommit(srcRepoDir, `origin/${ref}`);
  const onExpectedRef =
    currentBranch === ref ||
    (currentBranch === "HEAD" &&
      ((headCommit && refCommit && headCommit === refCommit) ||
        (headCommit && originRefCommit && headCommit === originRefCommit)));
  return {
    headCommit,
    currentBranch,
    dirtyInFrom,
    onExpectedRef: Boolean(onExpectedRef),
    cleanRef: refCommit ? ref : originRefCommit ? `origin/${ref}` : null,
  };
}

/**
 * Executes `fn(readRepoDir, sourceNote)` against a clean source directory.
 * When `isLocalCheckout` is on another branch or has uncommitted WIP in `mount.from`,
 * automatically reads from an isolated ephemeral worktree at `mount.ref` unless `fromLocal: true`.
 */
function withReadableSourceDir(srcRepoDir, mount, { isLocalCheckout, fromLocal = false }, fn) {
  if (!isLocalCheckout || fromLocal || !isGitRepo(srcRepoDir)) {
    return fn(srcRepoDir, null);
  }

  const state = inspectLocalCheckoutState(srcRepoDir, mount);
  if (state.onExpectedRef && state.dirtyInFrom.length === 0) {
    return fn(srcRepoDir, null);
  }

  if (state.cleanRef) {
    const reason = !state.onExpectedRef
      ? `local checkout is on "${state.currentBranch || "detached HEAD"}"`
      : `local checkout has uncommitted changes in "${mount.from}"`;
    const note = `${reason}; read cleanly from Git ref "${state.cleanRef}" (pass --from-local to pull local WIP)`;
    return withTempWorktree(srcRepoDir, { ref: state.cleanRef }, (wtDir) => fn(wtDir, note));
  }

  const targetRef = mount.ref || "main";
  if (!state.headCommit) {
    throw new Error(
      `Local upstream Git repository at ${srcRepoDir} has no commits yet. Make an initial commit or pass --from-local.`,
    );
  }
  const branchLabel = state.currentBranch && state.currentBranch !== "HEAD" ? state.currentBranch : "detached HEAD";
  const dirtySuffix =
    state.dirtyInFrom.length > 0 ? ` with ${state.dirtyInFrom.length} uncommitted file(s) in "${mount.from}"` : "";
  const hint =
    state.currentBranch && state.currentBranch !== "HEAD" && state.currentBranch !== targetRef
      ? `Pass --ref ${state.currentBranch} or --from-local.`
      : `Commit your changes, create branch "${targetRef}", or pass --from-local.`;
  throw new Error(
    `Local upstream checkout at ${srcRepoDir} is on "${branchLabel}"${dirtySuffix}, and ref "${targetRef}" does not exist. ${hint}`,
  );
}

/**
 * Registers a new source mount in `graft.json` and immediately pulls it.
 * - Rolls back `graft.json` and `.graft.local.json` cleanly if initial pull fails (zero zombie mounts).
 * - Auto-detects upstream default branch (`main`, `master`, etc.) when `ref` is omitted.
 * - Stores `--local` privately in `.graft.local.json` (excluded via `.git/info/exclude`) so `graft.json` stays portable.
 */
export function addMount(cwd, opts) {
  if (typeof cwd !== "string" || !opts || typeof opts !== "object") {
    throw new Error("addMount expects (cwd: string, options: { name, from, to, repo?, local?, ref?, ... }).");
  }
  const {
    name,
    repo,
    local,
    from,
    to,
    ref,
    include,
    exclude,
    header = true,
    saveLocal = false,
    fromLocal = false,
    force = false,
  } = opts;
  if (!name || !from || !to || (!repo && !local)) {
    throw new Error("Missing required arguments: provide <name>, --from <path>, --to <path>, and --repo <owner/repo> (or --local <dir>).");
  }
  assertSafeSubpath(cwd, to, "mount.to");
  if (
    typeof from !== "string" ||
    from.trim().length === 0 ||
    path.isAbsolute(from) ||
    from.includes("\0") ||
    from.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`Unsafe mount.from "${from}": must be a relative path inside the source repository (or "." for repo root).`);
  }

  const cleanFrom = normalizePosixRel(from);
  const cleanTo = normalizePosixRel(to);
  const hadManifest = fs.existsSync(manifestPath(cwd));
  const prevManifestRaw = hadManifest ? fs.readFileSync(manifestPath(cwd), "utf8") : null;
  const prevLocalLinks = readRepoLocalLinks(cwd);

  const manifest = readManifest(cwd);
  if (manifest.mounts[name] && !force) {
    throw new Error(
      `Mount "${name}" already exists in graft.json. Pass --force to replace it, or run \`graft pull ${name}\`.`,
    );
  }
  assertNoMountOverlap(manifest, name, cleanTo);

  const absLocal = local ? path.resolve(cwd, local) : null;
  if (absLocal && !fs.existsSync(absLocal)) {
    throw new Error(`Local upstream path does not exist: ${absLocal}`);
  }

  let resolvedRepo = repo;
  if (!resolvedRepo && absLocal) {
    resolvedRepo = (isGitRepo(absLocal) && detectRepoSlug(absLocal)) || path.basename(absLocal);
  }

  const resolvedRef =
    ref || detectDefaultBranch({ localDir: absLocal, repoSpec: resolvedRepo }) || "main";

  try {
    if (local) {
      setRepoLocalLink(cwd, name, local);
    }

    manifest.mounts[name] = {
      repo: resolvedRepo,
      ...(saveLocal && local ? { local } : {}),
      from: cleanFrom,
      to: cleanTo,
      ref: resolvedRef,
      ...(include && include.length > 0 ? { include } : {}),
      ...(exclude && exclude.length > 0 ? { exclude } : {}),
      header,
      files: {},
    };
    writeManifest(cwd, manifest);

    return pullMount(cwd, name, {
      fetchRemote: true,
      fromLocal,
      force,
      initialAdd: true,
    });
  } catch (err) {
    // Roll back manifest and local links completely so failed `add` never leaves zombie mounts
    if (hadManifest && prevManifestRaw !== null) {
      fs.writeFileSync(manifestPath(cwd), prevManifestRaw, "utf8");
    } else if (!hadManifest && fs.existsSync(manifestPath(cwd))) {
      fs.unlinkSync(manifestPath(cwd));
    }
    writeRepoLocalLinks(cwd, prevLocalLinks);
    throw err;
  }
}

/**
 * Removes a mount from `graft.json` and `.graft.local.json`, optionally deleting synced files.
 */
export function removeMount(cwd, mountName, { deleteFiles = false } = {}) {
  const manifest = readManifest(cwd);
  if (!mountName || !manifest.mounts[mountName]) {
    const avail = Object.keys(manifest.mounts).join(", ") || "(none)";
    throw new Error(`Mount "${mountName || ""}" not found in graft.json. Available: ${avail}`);
  }
  const mount = manifest.mounts[mountName];
  let removedFiles = 0;
  if (deleteFiles) {
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    for (const rel of Object.keys(mount.files ?? {})) {
      const fp = path.join(dstRoot, rel);
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        removeEmptyParents(path.dirname(fp), dstRoot);
        removedFiles += 1;
      }
    }
    removeEmptyParents(dstRoot, cwd);
  }
  delete manifest.mounts[mountName];
  writeManifest(cwd, manifest);
  removeRepoLocalLink(cwd, mountName);
  return { name: mountName, to: mount.to, deletedFiles: removedFiles };
}

/**
 * Pulls upstream files for one or all mounts with safe 3-way merge when both sides changed.
 * Supports `(cwd, mountName, opts)` or `(cwd, opts)`.
 */
export function pullMount(cwd, mountNameOrOpts = null, maybeOpts = {}) {
  const isOptsSecond = mountNameOrOpts && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts = isOptsSecond ? mountNameOrOpts : maybeOpts;
  const {
    fetchRemote = true,
    force = false,
    fromLocal = false,
    localOverride = null,
    initialAdd = false,
  } = opts;

  const manifest = readManifest(cwd);
  const names = resolveMountNames(manifest, mountName);
  const results = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
      mountName: name,
      fetchRemote,
      localOverride,
    });

    const mountResult = withReadableSourceDir(
      srcRepoDir,
      mount,
      { isLocalCheckout, fromLocal },
      (readRepoDir, sourceNote) => {
        const srcRoot = assertSafeSubpath(readRepoDir, mount.from, "mount.from", { allowRoot: true });
        const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");

        if (!fs.existsSync(srcRoot)) {
          throw new Error(`Source folder does not exist for mount "${name}": ${srcRoot}`);
        }

        const upstreamCommit = getHeadCommit(readRepoDir) || "local";
        const prevCommit = mount.commit ?? null;
        const prevFiles = mount.files ?? {};
        const upstreamRelFiles = walkFilteredFiles(srcRoot, mount);
        const upstreamSet = new Set(upstreamRelFiles);

        // Guard fresh `add` against silently overwriting pre-existing differing files unless `--force`
        if (initialAdd && !force) {
          for (const rel of upstreamRelFiles) {
            const dstPath = path.join(dstRoot, rel);
            if (!fs.existsSync(dstPath)) continue;
            const upHash = hashCanonicalBuffer(fs.readFileSync(path.join(srcRoot, rel)), rel);
            const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel);
            if (localHash !== upHash) {
              throw new Error(
                `Destination "${mount.to}/${rel}" already exists with different local content. Pass --force to overwrite it with upstream.`,
              );
            }
          }
        }

        const updated = [];
        const merged = [];
        const conflicts = [];
        const keptLocal = [];
        const removed = [];
        const nextFiles = {};
        let ensuredBaseCommit = false;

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

          // Never silently clear or overwrite unresolved 3-way conflict markers unless `--force`
          if (hasConflictMarkers(localBuf) && !force) {
            conflicts.push(rel);
            nextFiles[rel] = lockedHash ?? upHash;
            continue;
          }

          const localHash = hashCanonicalBuffer(localBuf, rel);

          if (localHash === upHash) {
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

          if (!ensuredBaseCommit && prevCommit) {
            ensureCommitAvailable(srcRepoDir, prevCommit);
            ensuredBaseCommit = true;
          }
          const baseBuf = getFileAtCommit(srcRepoDir, prevCommit, joinSourceRelPath(mount.from, rel));
          const baseText = baseBuf ? readCanonicalText(baseBuf, rel) : "";
          const oursText = readCanonicalText(localBuf, rel);
          const theirsText = readCanonicalText(upBuf, rel);

          const m = threeWayMerge(baseText, oursText, theirsText, {
            ours: `local:${mount.to}/${rel}`,
            base: `base@${(prevCommit || "none").slice(0, 8)}`,
            theirs: `upstream@${upstreamCommit.slice(0, 8)}`,
          });

          writeFileAtomic(dstPath, formatForDest(Buffer.from(m.content, "utf8"), rel, mount, upstreamCommit));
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
            keptLocal.push(rel);
            nextFiles[rel] = prevFiles[rel];
          }
        }

        mount.commit = upstreamCommit;
        mount.files = nextFiles;
        return {
          name,
          commit: upstreamCommit,
          resolvedVia,
          sourceNote,
          updated,
          merged,
          conflicts,
          keptLocal,
          removed,
        };
      },
    );

    results.push(mountResult);
  }

  writeManifest(cwd, manifest);
  return results;
}

function applyPushDelta(targetRoot, dstRoot, modified, added, deleted) {
  for (const item of [...modified, ...added]) {
    const targetPath = path.join(targetRoot, item.rel);
    const srcMode = fs.statSync(path.join(dstRoot, item.rel)).mode;
    const cleanBuf = isBinaryBuffer(item.buf)
      ? item.buf
      : Buffer.from(readCanonicalText(item.buf, item.rel), "utf8");
    writeFileAtomic(targetPath, cleanBuf, { mode: srcMode });
  }
  for (const rel of deleted) {
    const targetPath = path.join(targetRoot, rel);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      removeEmptyParents(path.dirname(targetPath), targetRoot);
    }
  }
}

/**
 * Pushes local edits made inside a grafted folder cleanly back to the upstream source repo
 * (stripping provenance headers automatically so upstream stays spotless).
 * Supports `(cwd, mountName, opts)` or `(cwd, opts)`.
 */
export function pushMount(cwd, mountNameOrOpts = null, maybeOpts = {}) {
  const isOptsSecond = mountNameOrOpts && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts = isOptsSecond ? mountNameOrOpts : maybeOpts;
  const {
    branch = null,
    commitMessage = null,
    dryRun = false,
    remote = false,
    localOverride = null,
  } = opts;

  const manifest = readManifest(cwd);
  const names = resolveMountNames(manifest, mountName);
  const results = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
      mountName: name,
      fetchRemote: !dryRun,
      localOverride,
    });

    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    const lockedFiles = mount.files ?? {};
    const localRelFiles = walkFilteredFiles(dstRoot, mount);
    const localSet = new Set(localRelFiles);

    const modified = [];
    const added = [];
    const deleted = [];
    const conflicted = [];

    for (const rel of localRelFiles) {
      const dstPath = path.join(dstRoot, rel);
      const localBuf = fs.readFileSync(dstPath);
      if (hasConflictMarkers(localBuf)) {
        conflicted.push(rel);
      }
      const localHash = hashCanonicalBuffer(localBuf, rel);
      const lockedHash = lockedFiles[rel];
      if (!lockedHash) {
        added.push({ rel, buf: localBuf, hash: localHash });
      } else if (localHash !== lockedHash) {
        modified.push({ rel, buf: localBuf, hash: localHash });
      }
    }

    if (conflicted.length > 0) {
      throw new Error(
        `Refusing to push mount "${name}": unresolved merge conflict markers found in ${conflicted.join(", ")}. Resolve the conflict markers first, then re-run \`graft push\`.`,
      );
    }

    for (const rel of Object.keys(lockedFiles)) {
      if (!localSet.has(rel)) {
        deleted.push(rel);
      }
    }

    if (modified.length === 0 && added.length === 0 && deleted.length === 0) {
      results.push({
        name,
        pushed: [],
        added: [],
        deleted: [],
        branch: null,
        commit: mount.commit ?? null,
        remotePushed: false,
        prUrl: null,
        resolvedVia,
      });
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
        remotePushed: false,
        prUrl: null,
        resolvedVia,
      });
      continue;
    }

    const upstreamIsGit = isGitRepo(srcRepoDir);
    if (!upstreamIsGit && (branch || commitMessage || remote)) {
      throw new Error(
        `Upstream directory "${srcRepoDir}" is not a Git repository; cannot use --branch, --commit, or --remote. Run \`graft push ${name}\` without Git flags to copy edits directly.`,
      );
    }

    const wantRemotePush = Boolean(remote || !isLocalCheckout);
    if (!isLocalCheckout && !branch) {
      throw new Error(
        `Mount "${name}" has no local checkout linked. To push a PR branch remotely, pass --branch <name> (e.g. \`graft push ${name} --branch graft/fix-${name} --commit "fix: ..."\`), or link a local checkout with \`graft link ${name} <path>\`.`,
      );
    }

    const effectiveCommitMsg =
      commitMessage || (wantRemotePush ? `graft(${name}): upstream local fixes` : null);
    const useWorktree = Boolean(branch && (effectiveCommitMsg || wantRemotePush) && upstreamIsGit);

    let nextCommit = getHeadCommit(srcRepoDir) || "local";
    let remotePushed = false;
    let prUrl = null;

    if (useWorktree) {
      const ref = mount.ref || "main";
      // If `branch` already exists (remotely or locally), stack cleanly on top of it so follow-up PR pushes fast-forward!
      const remoteExistingBranch = wantRemotePush ? fetchRemoteBranchIfExists(srcRepoDir, branch) : null;
      const localExistingBranch = resolveRefCommit(srcRepoDir, branch) ? branch : null;
      const baseRef =
        remoteExistingBranch ||
        localExistingBranch ||
        (!isLocalCheckout ? "HEAD" : null) ||
        (resolveRefCommit(srcRepoDir, `origin/${ref}`) ? `origin/${ref}` : null) ||
        (resolveRefCommit(srcRepoDir, ref) ? ref : null) ||
        "HEAD";

      withTempWorktree(srcRepoDir, { ref: baseRef, branch }, (wtDir) => {
        const wtSrcRoot = assertSafeSubpath(wtDir, mount.from, "mount.from", { allowRoot: true });
        applyPushDelta(wtSrcRoot, dstRoot, modified, added, deleted);
        runGit(["add", "--", mount.from], wtDir);
        const staged = runGit(["status", "--porcelain", "--", mount.from], wtDir, { allowFailure: true });
        if (staged) {
          runGit(["commit", "-m", effectiveCommitMsg], wtDir);
        }
        nextCommit = getHeadCommit(wtDir) || nextCommit;
        if (wantRemotePush) {
          if (!hasRemote(wtDir, "origin")) {
            throw new Error(`Upstream repo at ${srcRepoDir} has no "origin" remote to push branch "${branch}".`);
          }
          runGit(["push", "-u", "origin", branch], wtDir);
          remotePushed = true;
          prUrl = formatPrUrl(getRemoteUrl(wtDir, "origin"), branch);
        }
      });
    } else {
      if (branch && upstreamIsGit) {
        const dirty = getRepoDirtyFiles(srcRepoDir);
        if (dirty.length > 0) {
          throw new Error(
            `Upstream checkout at ${srcRepoDir} has uncommitted changes. Pass --commit "<msg>" so graft can commit cleanly inside an isolated worktree without touching your working directory.`,
          );
        }
        if (resolveRefCommit(srcRepoDir, branch)) {
          runGit(["checkout", branch], srcRepoDir);
        } else {
          runGit(["checkout", "-b", branch], srcRepoDir);
        }
      }

      const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
      applyPushDelta(srcRoot, dstRoot, modified, added, deleted);

      if (effectiveCommitMsg && upstreamIsGit) {
        runGit(["add", "--", mount.from], srcRepoDir);
        runGit(["commit", "-m", effectiveCommitMsg], srcRepoDir);
        nextCommit = getHeadCommit(srcRepoDir) || nextCommit;
      }
      if (wantRemotePush && upstreamIsGit) {
        const targetBranch = branch || getCurrentBranch(srcRepoDir);
        runGit(["push", "-u", "origin", targetBranch], srcRepoDir);
        remotePushed = true;
        prUrl = formatPrUrl(getRemoteUrl(srcRepoDir, "origin"), targetBranch);
      }
    }

    const ref = mount.ref || "main";
    const pushedToTrackedRef = !branch || branch === ref;
    // Only advance graft.json lock when upstream is non-Git OR we actually committed to the tracked ref!
    // Uncommitted local pushes & unmerged PR branches keep graft.json locked so a subsequent `graft pull` never reverts your work.
    const shouldUpdateLock = !upstreamIsGit || (pushedToTrackedRef && Boolean(effectiveCommitMsg));

    if (shouldUpdateLock) {
      const nextLocked = { ...lockedFiles };
      for (const item of [...modified, ...added]) {
        nextLocked[item.rel] = item.hash;
        if (mount.header !== false && !isBinaryBuffer(item.buf)) {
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
    }

    results.push({
      name,
      pushed: modified.map((x) => x.rel),
      added: added.map((x) => x.rel),
      deleted,
      branch: upstreamIsGit ? branch : null,
      commit: nextCommit,
      committed: Boolean(effectiveCommitMsg && upstreamIsGit),
      remotePushed,
      prUrl,
      isolatedWorktree: useWorktree,
      pushedToTrackedRef,
      resolvedVia,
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
export function checkMounts(
  cwd,
  { mountName = null, fetchRemote = false, fromLocal = false, localOverride = null } = {},
) {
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
    const localConflicted = [];
    const upstreamChanged = [];
    const upstreamAdded = [];
    const upstreamDeleted = [];

    const dstExists = fs.existsSync(dstRoot);
    const localRelFiles = dstExists ? walkFilteredFiles(dstRoot, mount) : [];
    const localSet = new Set(localRelFiles);

    for (const rel of localRelFiles) {
      const buf = fs.readFileSync(path.join(dstRoot, rel));
      if (hasConflictMarkers(buf)) {
        localConflicted.push(rel);
      }
      const hash = hashCanonicalBuffer(buf, rel);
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
    let resolvedVia = null;
    let sourceNote = null;
    let sourceError = null;

    try {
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
          if (fs.existsSync(srcRoot)) {
            sourceAvailable = true;
            upstreamCommit = getHeadCommit(readRepoDir);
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
          } else {
            sourceError = `Source folder does not exist: ${srcRoot}`;
          }
        },
      );
    } catch (err) {
      sourceAvailable = false;
      sourceError = err instanceof Error ? err.message : String(err);
    }

    const hasLocal = localModified.length > 0 || localAdded.length > 0 || localMissing.length > 0;
    const hasUpstream = upstreamChanged.length > 0 || upstreamAdded.length > 0 || upstreamDeleted.length > 0;
    const uninitialized = !mount.commit || !dstExists;

    let state = "in-sync";
    if (localConflicted.length > 0) state = "conflicted";
    else if (uninitialized) state = "broken";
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

    const [check] = checkMounts(cwd, { mountName: name, fetchRemote });
    if (check.state === "broken") {
      errors.push(
        `Mount "${name}" is broken/uninitialized (${check.sourceError || `missing destination "${mount.to}" or commit lock`}).`,
      );
    } else if (check.state === "conflicted") {
      errors.push(
        `Mount "${name}" has unresolved conflict markers in: ${check.localConflicted.join(", ")}.`,
      );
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
