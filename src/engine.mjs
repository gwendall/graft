import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  exactPathExists,
  findCaseInsensitiveMatch,
  findDirCaseBlocker,
  findMismatchedAncestorDir,
  matchesPatterns,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.mjs";
import {
  assertSafeGitRef,
  assertSafeRepoSpec,
  assertValidBranchName,
  detectDefaultBranch,
  detectRepoSlug,
  ensureCommitAvailable,
  fetchRemoteBranchIfExists,
  findIgnoredRepoPaths,
  formatPrUrl,
  getCurrentBranch,
  getFileAtCommit,
  getGitVersion,
  getHeadCommit,
  getRemoteUrl,
  getRepoDirtyFiles,
  getSourceCacheLockKey,
  hasRemote,
  isAncestorCommit,
  isBareGitRepo,
  isGitRepo,
  resolveCommitAuthorEnv,
  resolveRefCommit,
  resolveSourceRepo,
  runGit,
  threeWayMerge,
  withCacheLocks,
  withRepoLock,
  withTempWorktree,
} from "./git.mjs";
import {
  getLastPushedBranchCommit,
  listLinks,
  readRepoLocalLinks,
  recordPushedBranchCommit,
  removeRepoLocalLink,
  resolveLocalLink,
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

const FORBIDDEN_MOUNT_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);

function isForkedFile(rel, mount) {
  return Array.isArray(mount?.forked) && mount.forked.length > 0 && matchesPatterns(rel, mount.forked);
}

function assertValidMountName(name) {
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) ||
    FORBIDDEN_MOUNT_NAMES.has(name) ||
    name.includes("..") ||
    name.endsWith(".") ||
    name.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid mount name "${String(name)}": use 1-64 characters (letters, digits, ".", "_", "-") starting with a letter or digit, without "..", trailing ".", or ".lock".`,
    );
  }
}

function readCanonicalText(buf, relPath, { stripHeader = true } = {}) {
  const raw = buf.toString("utf8");
  return stripHeader ? stripProvenanceHeader(raw, relPath) : raw;
}

function joinSourceRelPath(mountFrom, relPath) {
  const clean = normalizePosixRel(mountFrom);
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
    if (!Object.hasOwn(manifest.mounts, name)) {
      throw new Error(`Mount "${name}" not found in graft.json. Available: ${names.join(", ") || "(none)"}`);
    }
    return [name];
  }
  return names;
}

function normalizePosixRel(p) {
  const norm = path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/\/+$/g, "");
  if (norm === "." || norm === "") return ".";
  return norm.replace(/^\.\//, "");
}

function pathsOverlap(a, b) {
  const na = normalizePosixRel(a).toLowerCase();
  const nb = normalizePosixRel(b).toLowerCase();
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

function assertNoManifestOverlaps(manifest) {
  const names = Object.keys(manifest.mounts);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (pathsOverlap(manifest.mounts[names[i]].to, manifest.mounts[names[j]].to)) {
        throw new Error(
          `Mounts "${names[i]}" ("${manifest.mounts[names[i]].to}") and "${names[j]}" ("${manifest.mounts[names[j]].to}") have overlapping destination paths.`,
        );
      }
    }
  }
}

function inspectLocalCheckoutState(srcRepoDir, mount) {
  const ref = mount.ref || "main";
  const refBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const isBare = isBareGitRepo(srcRepoDir);
  const headCommit = getHeadCommit(srcRepoDir);
  const currentBranch = getCurrentBranch(srcRepoDir);
  const subPath = mount.from === "." ? undefined : mount.from;
  const dirtyInFrom = isBare ? [] : getRepoDirtyFiles(srcRepoDir, subPath);
  // Explicit branch-first precedence matching remote clone/fetch;
  // when origin/<ref> is strictly ahead of local <ref>, prefer origin/<ref> so multi-machine/remote pushes never regress!
  const localBranchCommit = resolveRefCommit(srcRepoDir, `refs/heads/${refBranch}`);
  const originBranchCommit = resolveRefCommit(srcRepoDir, `refs/remotes/origin/${refBranch}`);
  const tagCommit = resolveRefCommit(srcRepoDir, `refs/tags/${ref}`);
  const rawCommit = resolveRefCommit(srcRepoDir, ref);
  const originAheadOfLocal = Boolean(
    localBranchCommit &&
      originBranchCommit &&
      localBranchCommit !== originBranchCommit &&
      isAncestorCommit(srcRepoDir, localBranchCommit, originBranchCommit),
  );
  const refCommit = originAheadOfLocal
    ? originBranchCommit
    : localBranchCommit || originBranchCommit || tagCommit || rawCommit;
  const cleanRef = originAheadOfLocal
    ? `refs/remotes/origin/${refBranch}`
    : localBranchCommit
      ? `refs/heads/${refBranch}`
      : originBranchCommit
        ? `refs/remotes/origin/${refBranch}`
        : tagCommit
          ? `refs/tags/${ref}`
          : rawCommit
            ? ref
            : null;
  const onExpectedRef =
    !isBare &&
    ((!originAheadOfLocal && currentBranch === refBranch) ||
      (currentBranch === "HEAD" && Boolean(headCommit && refCommit && headCommit === refCommit)));
  return {
    isBare,
    headCommit,
    currentBranch,
    dirtyInFrom,
    onExpectedRef: Boolean(onExpectedRef),
    cleanRef,
  };
}

function withReadableSourceDir(srcRepoDir, mount, { isLocalCheckout, fromLocal = false }, fn) {
  if (!isLocalCheckout || !isGitRepo(srcRepoDir)) {
    return fn(srcRepoDir, null);
  }

  const state = inspectLocalCheckoutState(srcRepoDir, mount);
  if (fromLocal) {
    if (state.isBare) {
      throw new Error(
        `Cannot use --from-local on bare Git repository at ${srcRepoDir}: bare repositories have no working tree.`,
      );
    }
    return fn(srcRepoDir, null);
  }
  if (!state.isBare && state.onExpectedRef && state.dirtyInFrom.length === 0) {
    return fn(srcRepoDir, null);
  }

  if (state.cleanRef) {
    const reason = state.isBare
      ? `local upstream at ${srcRepoDir} is a bare Git repository`
      : !state.onExpectedRef
        ? `local checkout is on "${state.currentBranch || "detached HEAD"}"`
        : `local checkout has uncommitted changes in "${mount.from}"`;
    const note = `${reason}; read cleanly from Git ref "${state.cleanRef}"${state.isBare ? "" : " (pass --from-local to pull local WIP)"}`;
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
 * Checks whether any ancestor segment between `dstRoot` and `dstPath` is currently a regular file
 * (happens when upstream replaces a file `foo` with a directory `foo/index.ts`).
 */
function findBlockingFileAncestor(dstRoot, dstPath) {
  const rootResolved = path.resolve(dstRoot);
  let cur = path.dirname(path.resolve(dstPath));
  while (cur.startsWith(rootResolved) && cur !== rootResolved) {
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isFile() || st.isSymbolicLink()) return cur;
    }
    cur = path.dirname(cur);
  }
  return null;
}

/**
 * Registers a new source mount in `graft.json` and immediately pulls it.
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
    forked,
    mode,
    header = true,
    saveLocal = false,
    fromLocal = false,
    force = false,
  } = opts;
  if (!name || !from || !to || (!repo && !local)) {
    throw new Error("Missing required arguments: provide <name>, --from <path>, --to <path>, and --repo <owner/repo> (or --local <dir>).");
  }
  assertValidMountName(name);
  assertSafeSubpath(cwd, to, "mount.to");
  if (repo) assertSafeRepoSpec(repo);
  if (ref) assertSafeGitRef(ref);
  if (mode !== undefined && mode !== "both" && mode !== "pull") {
    throw new Error(`Invalid mount mode "${String(mode)}": expected "both" or "pull".`);
  }
  if (
    typeof from !== "string" ||
    from.trim().length === 0 ||
    path.isAbsolute(from) ||
    from.includes("\0") ||
    from.split(/[\\/]/).includes("..") ||
    from.replace(/\\/g, "/").split("/").some((s) => s.toLowerCase() === ".git")
  ) {
    throw new Error(`Unsafe mount.from "${from}": must be a relative path inside the source repository (or "." for repo root) and cannot access ".git".`);
  }

  const cleanFrom = normalizePosixRel(from);
  const cleanTo = normalizePosixRel(to);
  assertNoSymlinkSegments(cwd, assertSafeSubpath(cwd, cleanTo, "mount.to"), "mount.to");

  return withRepoLock(cwd, () => {
    const hadManifest = fs.existsSync(manifestPath(cwd));
    const prevManifestRaw = hadManifest ? fs.readFileSync(manifestPath(cwd), "utf8") : null;
    const prevLocalLinks = readRepoLocalLinks(cwd);

    const manifest = readManifest(cwd);
    if (Object.hasOwn(manifest.mounts, name) && !force) {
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
      const fallbackSlug = path
        .basename(absLocal)
        .replace(/\s+/g, "-")
        .replace(/^-+/, "");
      resolvedRepo = (isGitRepo(absLocal) && detectRepoSlug(absLocal)) || fallbackSlug || "local-repo";
    }

    const directLocalRepo =
      resolvedRepo &&
      (resolvedRepo.startsWith("/") ||
        resolvedRepo.startsWith("./") ||
        resolvedRepo.startsWith("../") ||
        /^[a-zA-Z]:[\\/]/.test(resolvedRepo))
        ? path.resolve(cwd, resolvedRepo)
        : null;
    const detectedLocalDir =
      absLocal ||
      resolveLocalLink(cwd, name, { repo: resolvedRepo })?.dir ||
      (directLocalRepo && fs.existsSync(directLocalRepo) ? directLocalRepo : null);
    const resolvedRef =
      ref || detectDefaultBranch({ localDir: detectedLocalDir, repoSpec: resolvedRepo }) || "main";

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
        ...(forked && forked.length > 0 ? { forked } : {}),
        ...(mode === "pull" || mode === "both" ? { mode } : {}),
        header,
        files: {},
      };
      writeManifest(cwd, manifest);

      return pullMountInternal(cwd, name, {
        fetchRemote: true,
        fromLocal,
        force,
        initialAdd: true,
      });
    } catch (err) {
      if (hadManifest && prevManifestRaw !== null) {
        fs.writeFileSync(manifestPath(cwd), prevManifestRaw, "utf8");
      } else if (!hadManifest && fs.existsSync(manifestPath(cwd))) {
        fs.unlinkSync(manifestPath(cwd));
      }
      writeRepoLocalLinks(cwd, prevLocalLinks);
      throw err;
    }
  });
}

/**
 * Removes a mount from `graft.json` and `.graft.local.json`, optionally deleting synced files.
 */
export function removeMount(cwd, mountName, { deleteFiles = false } = {}) {
  return withRepoLock(cwd, () => {
    const manifest = readManifest(cwd);
    if (!mountName || !Object.hasOwn(manifest.mounts, mountName)) {
      const avail = Object.keys(manifest.mounts).join(", ") || "(none)";
      throw new Error(`Mount "${mountName || ""}" not found in graft.json. Available: ${avail}`);
    }
    const mount = manifest.mounts[mountName];
    let removedFiles = 0;
    if (deleteFiles) {
      const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
      assertNoSymlinkSegments(cwd, dstRoot, "mount.to");
      // Pre-validate ALL tracked file paths before unlinking anything (zero partial deletions!)
      const toUnlink = [];
      for (const rel of Object.keys(mount.files ?? {})) {
        const fp = assertSafeSubpath(dstRoot, rel, "mount.files entry");
        assertNoSymlinkSegments(cwd, fp, "mount.files entry");
        toUnlink.push({ rel, fp });
      }
      for (const { rel, fp } of toUnlink) {
        if (exactPathExists(dstRoot, rel) && fs.lstatSync(fp).isFile()) {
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
  });
}

/**
 * Pulls upstream files for one or all mounts with safe 3-way merge, case-only rename safety,
 * and file <-> directory replacement handling.
 */
export function pullMount(cwd, mountNameOrOpts = null, maybeOpts = {}) {
  return withRepoLock(cwd, () => pullMountInternal(cwd, mountNameOrOpts, maybeOpts));
}

function pullMountInternal(cwd, mountNameOrOpts = null, maybeOpts = {}) {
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
  assertNoManifestOverlaps(manifest);
  const names = resolveMountNames(manifest, mountName);
  const results = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const cacheLockKey = getSourceCacheLockKey(cwd, mount, { mountName: name, localOverride });
    const mountResult = withCacheLocks([cacheLockKey], () => {
      const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
        mountName: name,
        fetchRemote,
        localOverride,
      });

      return withReadableSourceDir(
        srcRepoDir,
        mount,
        { isLocalCheckout, fromLocal },
        (readRepoDir, sourceNote) => {
          const srcRoot = assertSafeSubpath(readRepoDir, mount.from, "mount.from", { allowRoot: true });
          const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
          assertNoSymlinkSegments(readRepoDir, srcRoot, "mount.from");
          assertNoSymlinkSegments(cwd, dstRoot, "mount.to");

          if (!fs.existsSync(srcRoot) || !fs.lstatSync(srcRoot).isDirectory()) {
            throw new Error(`Source folder does not exist or is not a directory for mount "${name}": ${srcRoot}`);
          }

          const upstreamCommit = getHeadCommit(readRepoDir) || "local";
          const prevCommit = mount.commit ?? null;
          const prevFiles = mount.files ?? {};
          const prevFileCommits = mount.fileCommits ?? Object.create(null);
          const upstreamRelFiles = walkFilteredFiles(srcRoot, mount);
          const upstreamSet = new Set(upstreamRelFiles);

          const stripHeader = mount.header !== false;
          // Check if an ancestor strictly above `dstRoot` is a regular file (cannot be fixed with --force)
          const blockingAboveDst = findBlockingFileAncestor(cwd, dstRoot);
          if (blockingAboveDst) {
            const blockRel = path.relative(cwd, blockingAboveDst).replace(/\\/g, "/");
            throw new Error(
              `Cannot mount to "${mount.to}": parent path "${blockRel}" is a regular file.`,
            );
          }
          // Check if `dstRoot` itself is an existing regular file
          if (fs.existsSync(dstRoot) && !fs.lstatSync(dstRoot).isDirectory()) {
            if (!force) {
              throw new Error(
                `Destination "${mount.to}" already exists as a file. Pass --force to replace it with upstream.`,
              );
            }
            fs.unlinkSync(dstRoot);
          }

          // Guard fresh `add` against mismatched-case ancestor dirs (cannot be resolved safely even with --force!)
          if (initialAdd && fs.existsSync(dstRoot)) {
            for (const rel of upstreamRelFiles) {
              const badAnc = findMismatchedAncestorDir(dstRoot, rel);
              if (badAnc) {
                throw new Error(
                  `Destination "${mount.to}/${rel}" conflicts with existing directory "${mount.to}/${badAnc}/" with different casing. Rename or remove it first.`,
                );
              }
            }
          }

          // Guard fresh `add` against silently overwriting pre-existing differing files or File <-> Dir collisions unless `--force`
          if (initialAdd && !force) {
            for (const rel of upstreamRelFiles) {
              const dstPath = assertSafeSubpath(dstRoot, rel, "destination file");
              assertNoSymlinkSegments(cwd, dstPath, "destination file");
              const blockingFile = findBlockingFileAncestor(dstRoot, dstPath);
              if (blockingFile) {
                const blockRel = path.relative(dstRoot, blockingFile).replace(/\\/g, "/");
                throw new Error(
                  `Destination "${mount.to}/${rel}" conflicts with existing file "${mount.to}/${blockRel}". Pass --force to replace it with upstream.`,
                );
              }
              if (!fs.existsSync(dstPath)) continue;
              const dstStat = fs.lstatSync(dstPath);
              if (dstStat.isDirectory()) {
                if (fs.readdirSync(dstPath).length > 0) {
                  throw new Error(
                    `Destination "${mount.to}/${rel}" conflicts with existing non-empty directory "${mount.to}/${rel}/". Pass --force to replace it with upstream.`,
                  );
                }
                continue;
              }
              if (!dstStat.isFile()) continue;
              const upHash = hashCanonicalBuffer(fs.readFileSync(path.join(srcRoot, rel)), rel, { stripHeader });
              const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel, { stripHeader });
              if (localHash !== upHash) {
                throw new Error(
                  `Destination "${mount.to}/${rel}" already exists with different local content. Pass --force to overwrite it with upstream.`,
                );
              }
            }
          }

          // Ensure destination folder exists even when upstream folder is empty or 100% excluded
          fs.mkdirSync(dstRoot, { recursive: true });

          const updated = [];
          const merged = [];
          const conflicts = [];
          const keptLocal = [];
          const removed = [];
          const nextFiles = Object.create(null);
          const nextFileCommits = Object.create(null);
          const ensuredBaseCommits = new Set();
          let hasDeferredConflict = false;

          // Step 1: Pre-validate ALL case-only renames (`Foo.ts` -> `foo.ts` and `Components/*` -> `components/*`)
          // BEFORE moving any files, and stage with atomic rollback on error!
          const upstreamLowerMap = new Map();
          for (const rel of upstreamRelFiles) {
            const lower = rel.toLowerCase();
            if (!upstreamLowerMap.has(lower)) upstreamLowerMap.set(lower, rel);
          }
          const effectivePrevFiles = Object.assign(Object.create(null), prevFiles);
          const effectivePrevFileCommits = Object.assign(Object.create(null), prevFileCommits);
          const caseRenamedOldPaths = new Set();
          const caseRenamedFrom = new Map();
          const blockedCaseRenames = new Map(); // newRel -> oldRel
          const caseRenamePlans = [];

          for (const oldRel of Object.keys(prevFiles)) {
            if (upstreamSet.has(oldRel)) continue;
            const newRel = upstreamLowerMap.get(oldRel.toLowerCase());
            if (!newRel || newRel === oldRel || Object.hasOwn(prevFiles, newRel)) continue;
            const oldDst = assertSafeSubpath(dstRoot, oldRel, "mount.files entry");
            const newDst = assertSafeSubpath(dstRoot, newRel, "destination file");
            assertNoSymlinkSegments(cwd, oldDst, "mount.files entry");
            assertNoSymlinkSegments(cwd, newDst, "destination file");
            if (exactPathExists(dstRoot, oldRel) && fs.lstatSync(oldDst).isFile()) {
              // On case-sensitive FS, never clobber a pre-existing distinct file/dir at `newDst`!
              if (exactPathExists(dstRoot, newRel)) {
                continue;
              }
              // Never rename an unresolved conflicted file or a binary file modified on both sides,
              // so disk casing and graft.json stay aligned and Pull 2 still finds the true 3-way merge ancestor under `oldRel`!
              const oldLocalBuf = fs.readFileSync(oldDst);
              if (!force && hasConflictMarkers(oldLocalBuf)) {
                blockedCaseRenames.set(newRel, oldRel);
                caseRenamedOldPaths.add(oldRel);
                continue;
              }
              if (!force) {
                const newSrcPath = assertSafeSubpath(srcRoot, newRel, "source file");
                const newUpBuf = fs.readFileSync(newSrcPath);
                if (isBinaryBuffer(newUpBuf) || isBinaryBuffer(oldLocalBuf)) {
                  const oldLocalHash = hashCanonicalBuffer(oldLocalBuf, oldRel, { stripHeader });
                  const newUpHash = hashCanonicalBuffer(newUpBuf, newRel, { stripHeader });
                  if (oldLocalHash !== newUpHash && oldLocalHash !== prevFiles[oldRel] && newUpHash !== prevFiles[oldRel]) {
                    blockedCaseRenames.set(newRel, oldRel);
                    caseRenamedOldPaths.add(oldRel);
                    continue;
                  }
                }
              }
              caseRenamePlans.push({ oldRel, newRel, oldDst, newDst });
            } else {
              // Consumer already has target casing on disk (e.g. from watch) or deleted oldRel
              caseRenamedOldPaths.add(oldRel);
              caseRenamedFrom.set(newRel, oldRel);
              effectivePrevFiles[newRel] = prevFiles[oldRel];
              delete effectivePrevFiles[oldRel];
              if (Object.hasOwn(prevFileCommits, oldRel)) {
                effectivePrevFileCommits[newRel] = prevFileCommits[oldRel];
                delete effectivePrevFileCommits[oldRel];
              }
            }
          }

          // Pre-compute every file that will vacate old-cased dirs (case renames + clean upstream deletions)
          const vacatingSet = new Set(caseRenamePlans.map((p) => p.oldRel));
          for (const rel of Object.keys(prevFiles)) {
            if (upstreamSet.has(rel) || vacatingSet.has(rel)) continue;
            if (!exactPathExists(dstRoot, rel)) continue;
            const dstPath = assertSafeSubpath(dstRoot, rel, "mount.files entry");
            assertNoSymlinkSegments(cwd, dstPath, "mount.files entry");
            if (!fs.lstatSync(dstPath).isFile()) continue;
            const buf = fs.readFileSync(dstPath);
            if (!force && hasConflictMarkers(buf)) continue;
            const lh = hashCanonicalBuffer(buf, rel, { stripHeader });
            if (lh === prevFiles[rel] || force) {
              vacatingSet.add(rel);
            }
          }

          // Filter out directory-case renames that are blocked by an untracked or kept-local sibling on APFS/NTFS
          const readyCaseRenames = [];
          for (const plan of caseRenamePlans) {
            const blocker = findDirCaseBlocker(dstRoot, plan.oldRel, plan.newRel, vacatingSet);
            if (blocker) {
              blockedCaseRenames.set(plan.newRel, plan.oldRel);
              caseRenamedOldPaths.add(plan.oldRel);
              continue;
            }
            caseRenamedOldPaths.add(plan.oldRel);
            caseRenamedFrom.set(plan.newRel, plan.oldRel);
            effectivePrevFiles[plan.newRel] = prevFiles[plan.oldRel];
            delete effectivePrevFiles[plan.oldRel];
            if (Object.hasOwn(prevFileCommits, plan.oldRel)) {
              effectivePrevFileCommits[plan.newRel] = prevFileCommits[plan.oldRel];
              delete effectivePrevFileCommits[plan.oldRel];
            }
            readyCaseRenames.push(plan);
          }

          // Execute staging, Step 2 deletions, and restore with atomic rollback if anything throws!
          const stagedCaseRenames = [];
          try {
            for (const plan of readyCaseRenames) {
              const tmpDst = path.join(
                dstRoot,
                `.graft-case-${process.pid}-${Date.now()}-${stagedCaseRenames.length}-${Math.random().toString(16).slice(2, 8)}`,
              );
              fs.renameSync(plan.oldDst, tmpDst);
              stagedCaseRenames.push({ ...plan, tmpDst, restored: false });
            }

            // Step 2: Handle true upstream deletions BEFORE restoring case-renamed dirs so sibling deletions empty old dirs too!
            for (const rel of Object.keys(prevFiles)) {
              if (upstreamSet.has(rel) || caseRenamedOldPaths.has(rel)) continue;
              // If user narrowed include/exclude in graft.json to release this file from sync,
              // keep the local file untouched on disk and prune it cleanly from mount.files!
              if (!matchesPatterns(rel, mount.include, mount.exclude)) {
                keptLocal.push(rel);
                continue;
              }
              const dstPath = assertSafeSubpath(dstRoot, rel, "mount.files entry");
              assertNoSymlinkSegments(cwd, dstPath, "mount.files entry");
              if (!exactPathExists(dstRoot, rel)) {
                removed.push(rel);
                continue;
              }
              if (!fs.lstatSync(dstPath).isFile()) {
                removed.push(rel);
                continue;
              }
              const localBuf = fs.readFileSync(dstPath);
              if (hasConflictMarkers(localBuf) && !force) {
                conflicts.push(rel);
                hasDeferredConflict = true;
                nextFiles[rel] = prevFiles[rel];
                if (Object.hasOwn(prevFileCommits, rel)) {
                  nextFileCommits[rel] = prevFileCommits[rel];
                }
                continue;
              }
              const localHash = hashCanonicalBuffer(localBuf, rel, { stripHeader });
              if (localHash === prevFiles[rel] || force) {
                fs.unlinkSync(dstPath);
                removeEmptyParents(path.dirname(dstPath), dstRoot);
                removed.push(rel);
              } else {
                keptLocal.push(rel);
                nextFiles[rel] = prevFiles[rel];
                const keptCommit = prevFileCommits[rel] || prevCommit;
                if (keptCommit) {
                  nextFileCommits[rel] = keptCommit;
                }
              }
            }

            // Complete batch two-phase case renames: remove all emptied old parent dirs FIRST, then restore to new cased paths!
            for (const item of stagedCaseRenames) {
              removeEmptyParents(path.dirname(item.oldDst), dstRoot);
            }
            for (const item of stagedCaseRenames) {
              fs.mkdirSync(path.dirname(item.newDst), { recursive: true });
              fs.renameSync(item.tmpDst, item.newDst);
              item.restored = true;
              if (!exactPathExists(dstRoot, item.newRel)) {
                blockedCaseRenames.set(item.newRel, item.oldRel);
                // Restore original path casing whenever any segment changed case
                if (item.oldRel !== item.newRel) {
                  try {
                    fs.mkdirSync(path.dirname(item.oldDst), { recursive: true });
                    fs.renameSync(item.newDst, item.oldDst);
                  } catch {}
                }
              }
            }
          } catch (err) {
            for (const item of stagedCaseRenames) {
              if (!item.restored && fs.existsSync(item.tmpDst)) {
                try {
                  fs.mkdirSync(path.dirname(item.oldDst), { recursive: true });
                  fs.renameSync(item.tmpDst, item.oldDst);
                } catch {}
              }
            }
            throw err;
          }

          // Step 3: Add, update, or 3-way merge all upstream files
          for (const rel of upstreamRelFiles) {
            if (blockedCaseRenames.has(rel)) {
              const oldRel = blockedCaseRenames.get(rel);
              conflicts.push(rel);
              hasDeferredConflict = true;
              if (Object.hasOwn(prevFiles, oldRel)) {
                nextFiles[oldRel] = prevFiles[oldRel];
                if (Object.hasOwn(prevFileCommits, oldRel)) {
                  nextFileCommits[oldRel] = prevFileCommits[oldRel];
                }
              }
              continue;
            }

            const srcPath = assertSafeSubpath(srcRoot, rel, "source file");
            const dstPath = assertSafeSubpath(dstRoot, rel, "destination file");
            assertNoSymlinkSegments(cwd, dstPath, "destination file");
            const srcMode = fs.statSync(srcPath).mode;
            const upBuf = fs.readFileSync(srcPath);
            const upHash = hashCanonicalBuffer(upBuf, rel, { stripHeader });
            const lockedHash = Object.hasOwn(effectivePrevFiles, rel) ? effectivePrevFiles[rel] : null;
            const fileBaseCommit = effectivePrevFileCommits[rel] || prevCommit;
            const deferKey = caseRenamedFrom.get(rel) ?? rel;
            const recordDeferredLock = () => {
              if (lockedHash !== null) {
                nextFiles[deferKey] = lockedHash;
                if (fileBaseCommit && fileBaseCommit !== prevCommit) {
                  nextFileCommits[deferKey] = fileBaseCommit;
                }
              }
            };

            // Handle File -> Directory replacement (an ancestor path is still a regular file)
            const blockingFile = findBlockingFileAncestor(dstRoot, dstPath);
            if (blockingFile) {
              if (force) {
                fs.unlinkSync(blockingFile);
                removeEmptyParents(path.dirname(blockingFile), dstRoot);
              } else {
                conflicts.push(rel);
                hasDeferredConflict = true;
                recordDeferredLock();
                continue;
              }
            }

            // Handle Directory -> File replacement (`dstPath` is currently a directory)
            if (fs.existsSync(dstPath) && fs.lstatSync(dstPath).isDirectory()) {
              const remaining = fs.readdirSync(dstPath);
              if (remaining.length === 0 || force) {
                fs.rmSync(dstPath, { recursive: true, force: true });
                removeEmptyParents(path.dirname(dstPath), dstRoot);
              } else {
                conflicts.push(rel);
                hasDeferredConflict = true;
                recordDeferredLock();
                continue;
              }
            }

            if (!fs.existsSync(dstPath)) {
              if (lockedHash !== null && !force) {
                if (upHash !== lockedHash) {
                  // Modify/delete conflict: consumer deleted locally while upstream modified it!
                  conflicts.push(rel);
                  hasDeferredConflict = true;
                  recordDeferredLock();
                  continue;
                }
                // Only local deleted it (upstream unchanged): preserve local deletion unless --force
                keptLocal.push(rel);
                nextFiles[rel] = lockedHash;
                if (caseRenamedFrom.has(rel)) {
                  nextFileCommits[rel] = upstreamCommit;
                } else if (fileBaseCommit && fileBaseCommit !== prevCommit) {
                  nextFileCommits[rel] = fileBaseCommit;
                }
                continue;
              }
              if (findMismatchedAncestorDir(dstRoot, rel)) {
                conflicts.push(rel);
                hasDeferredConflict = true;
                recordDeferredLock();
                continue;
              }
              writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
              nextFiles[rel] = upHash;
              nextFileCommits[rel] = upstreamCommit;
              if (!updated.includes(rel)) updated.push(rel);
              continue;
            }

            const localBuf = fs.readFileSync(dstPath);

            if (hasConflictMarkers(localBuf) && !force) {
              conflicts.push(rel);
              hasDeferredConflict = true;
              recordDeferredLock();
              continue;
            }

            const localHash = hashCanonicalBuffer(localBuf, rel, { stripHeader });
            const caseMismatchRel = !exactPathExists(dstRoot, rel) ? findCaseInsensitiveMatch(dstRoot, rel) : null;

            if (localHash === upHash) {
              let renamedCase = false;
              if (caseMismatchRel) {
                const blocker = findDirCaseBlocker(dstRoot, caseMismatchRel, rel, new Set([caseMismatchRel]));
                if (blocker) {
                  conflicts.push(rel);
                  hasDeferredConflict = true;
                  recordDeferredLock();
                  continue;
                }
                const mismatchPath = assertSafeSubpath(dstRoot, caseMismatchRel, "destination file");
                const tmpDst = path.join(
                  dstRoot,
                  `.graft-case-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
                );
                fs.renameSync(mismatchPath, tmpDst);
                try {
                  removeEmptyParents(path.dirname(mismatchPath), dstRoot);
                  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
                  fs.renameSync(tmpDst, dstPath);
                } catch (err) {
                  if (fs.existsSync(tmpDst)) {
                    try {
                      fs.mkdirSync(path.dirname(mismatchPath), { recursive: true });
                      fs.renameSync(tmpDst, mismatchPath);
                    } catch {}
                  }
                  throw err;
                }
                if (!exactPathExists(dstRoot, rel)) {
                  conflicts.push(rel);
                  hasDeferredConflict = true;
                  recordDeferredLock();
                  continue;
                }
                renamedCase = true;
              }
              const wasCaseRenamed = caseRenamedFrom.has(rel) || renamedCase;
              if (
                (fileBaseCommit !== upstreamCommit || wasCaseRenamed) &&
                mount.header !== false &&
                !isBinaryBuffer(upBuf)
              ) {
                writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
              }
              if (wasCaseRenamed && !updated.includes(rel)) updated.push(rel);
              nextFiles[rel] = upHash;
              nextFileCommits[rel] = upstreamCommit;
              continue;
            }

            // Treat untracked consumer-added files (`lockedHash === null`) as dirty (add/add collision -> 3-way merge, never silent clobber!)
            const localDirty = lockedHash === null || localHash !== lockedHash;
            const upstreamChanged = lockedHash === null || upHash !== lockedHash;

            if (!localDirty || force) {
              if (caseMismatchRel) {
                const blocker = findDirCaseBlocker(dstRoot, caseMismatchRel, rel, new Set([caseMismatchRel]));
                if (blocker) {
                  conflicts.push(rel);
                  hasDeferredConflict = true;
                  recordDeferredLock();
                  continue;
                }
                const mismatchPath = assertSafeSubpath(dstRoot, caseMismatchRel, "destination file");
                if (fs.existsSync(mismatchPath) && fs.lstatSync(mismatchPath).isFile()) {
                  fs.unlinkSync(mismatchPath);
                  removeEmptyParents(path.dirname(mismatchPath), dstRoot);
                }
              }
              if (findMismatchedAncestorDir(dstRoot, rel)) {
                conflicts.push(rel);
                hasDeferredConflict = true;
                recordDeferredLock();
                continue;
              }
              writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
              nextFiles[rel] = upHash;
              nextFileCommits[rel] = upstreamCommit;
              if (!updated.includes(rel)) updated.push(rel);
              continue;
            }

            if (!upstreamChanged) {
              nextFiles[rel] = lockedHash;
              if (caseRenamedFrom.has(rel)) {
                // Pure case-only rename with unchanged content: upstreamCommit holds the exact base content under `rel`!
                nextFileCommits[rel] = upstreamCommit;
              } else if (fileBaseCommit && fileBaseCommit !== prevCommit) {
                nextFileCommits[rel] = fileBaseCommit;
              }
              keptLocal.push(rel);
              continue;
            }

            // Both local and upstream changed (or add/add collision): attempt real 3-way merge using git merge-file
            if (isBinaryBuffer(upBuf) || isBinaryBuffer(localBuf)) {
              conflicts.push(rel);
              hasDeferredConflict = true;
              recordDeferredLock();
              continue;
            }

            if (fileBaseCommit && lockedHash !== null && !ensuredBaseCommits.has(fileBaseCommit)) {
              ensureCommitAvailable(srcRepoDir, fileBaseCommit);
              ensuredBaseCommits.add(fileBaseCommit);
            }
            const baseLookupRel = caseRenamedFrom.get(rel) ?? rel;
            const baseBuf =
              lockedHash !== null
                ? getFileAtCommit(srcRepoDir, fileBaseCommit, joinSourceRelPath(mount.from, baseLookupRel))
                : null;
            const baseText = baseBuf ? readCanonicalText(baseBuf, rel, { stripHeader }) : "";
            const oursText = readCanonicalText(localBuf, rel, { stripHeader });
            const theirsText = readCanonicalText(upBuf, rel, { stripHeader });

            const m = threeWayMerge(baseText, oursText, theirsText, {
              ours: `local:${mount.to}/${rel}`,
              base: `base@${(fileBaseCommit || "none").slice(0, 8)}`,
              theirs: `upstream@${upstreamCommit.slice(0, 8)}`,
            });

            if (caseMismatchRel) {
              const blocker = findDirCaseBlocker(dstRoot, caseMismatchRel, rel, new Set([caseMismatchRel]));
              if (blocker) {
                conflicts.push(rel);
                hasDeferredConflict = true;
                recordDeferredLock();
                continue;
              }
              const mismatchPath = assertSafeSubpath(dstRoot, caseMismatchRel, "destination file");
              if (fs.existsSync(mismatchPath) && fs.lstatSync(mismatchPath).isFile()) {
                fs.unlinkSync(mismatchPath);
                removeEmptyParents(path.dirname(mismatchPath), dstRoot);
              }
            }

            writeFileAtomic(dstPath, formatForDest(Buffer.from(m.content, "utf8"), rel, mount, upstreamCommit), {
              mode: srcMode,
            });
            nextFiles[rel] = upHash;
            nextFileCommits[rel] = upstreamCommit;
            if (m.conflict) {
              conflicts.push(rel);
            } else {
              merged.push(rel);
            }
          }

          // Keep prevCommit when any file deferred its merge (unresolved markers / binary / modify-delete / File<->Dir),
          // and ALWAYS preserve sparse per-file commits whenever any retained file's commit differs from final mount.commit
          // (e.g. Step 2 keptLocal after upstream deletion, or files already updated while another file deferred)!
          if (!hasDeferredConflict || !prevCommit) {
            mount.commit = upstreamCommit;
          }
          const finalCommit = mount.commit;
          const sparseCommits = Object.create(null);
          let hasSparse = false;
          for (const [f, cSha] of Object.entries(nextFileCommits)) {
            if (Object.hasOwn(nextFiles, f) && cSha && cSha !== finalCommit) {
              sparseCommits[f] = cSha;
              hasSparse = true;
            }
          }
          if (hasSparse) {
            mount.fileCommits = sparseCommits;
          } else {
            delete mount.fileCommits;
          }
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
    });

    writeManifest(cwd, manifest);
    results.push(mountResult);
  }

  return results;
}

function findStaleUpstreamFiles(baseRepoDir, mount, lockedFiles, modified, added, deleted) {
  const baseSrcRoot = assertSafeSubpath(baseRepoDir, mount.from, "mount.from", { allowRoot: true });
  if (!fs.existsSync(baseSrcRoot)) {
    // If mount.from was deleted upstream, every locally-modified file was deleted upstream and is stale!
    return modified.map((m) => m.rel);
  }
  const stripHeader = mount.header !== false;
  const stale = [];

  const deletedSet = new Set(deleted);

  for (const item of modified) {
    const upPath = path.join(baseSrcRoot, item.rel);
    if (!exactPathExists(baseSrcRoot, item.rel) || !fs.lstatSync(upPath).isFile()) {
      stale.push(item.rel);
      continue;
    }
    const upHash = hashCanonicalBuffer(fs.readFileSync(upPath), item.rel, { stripHeader });
    if (upHash !== lockedFiles[item.rel] && upHash !== item.hash) {
      stale.push(item.rel);
    }
  }

  for (const item of added) {
    const upPath = path.join(baseSrcRoot, item.rel);
    if (exactPathExists(baseSrcRoot, item.rel) && fs.lstatSync(upPath).isFile()) {
      const upHash = hashCanonicalBuffer(fs.readFileSync(upPath), item.rel, { stripHeader });
      if (upHash !== item.hash) {
        stale.push(item.rel);
      }
      continue;
    }
    const caseHit = findCaseInsensitiveMatch(baseSrcRoot, item.rel);
    if (caseHit && !deletedSet.has(caseHit)) {
      const hitPath = path.join(baseSrcRoot, caseHit);
      // Only flag file case-collision (not a directory being cleanly replaced via Dir->File swap)
      if (fs.existsSync(hitPath) && fs.lstatSync(hitPath).isFile()) {
        stale.push(item.rel);
      }
    }
  }

  for (const rel of deleted) {
    const upPath = path.join(baseSrcRoot, rel);
    if (exactPathExists(baseSrcRoot, rel) && fs.lstatSync(upPath).isFile()) {
      const upHash = hashCanonicalBuffer(fs.readFileSync(upPath), rel, { stripHeader });
      if (upHash !== lockedFiles[rel]) {
        stale.push(rel);
      }
    } else if (findCaseInsensitiveMatch(baseSrcRoot, rel)) {
      // Upstream case-renamed `Foo.ts -> foo.ts`: treat as stale so consumer deletion does not silently drop it!
      stale.push(rel);
    }
  }

  return stale;
}

function applyPushDelta(targetRepoDir, targetRoot, dstRoot, mount, modified, added, deleted, { upstreamIsGit = false, force = false } = {}) {
  assertNoSymlinkSegments(targetRepoDir, targetRoot, "mount.from");
  const stripHeader = mount.header !== false;

  // Detect case-only renames (`Foo.ts` -> `foo.ts`) so Git index updates cleanly on macOS APFS / Windows NTFS (`core.ignorecase=true`)
  const addedLowerMap = new Map(added.map((a) => [a.rel.toLowerCase(), a]));
  const caseRenamedOld = new Set();
  const caseRenamedNew = new Set();
  const deletedSet = new Set(deleted);

  // Pre-check directory-case-changing renames BEFORE mutating upstream disk so blocked APFS/NTFS renames fail atomically!
  for (const rel of deleted) {
    const matchingNew = addedLowerMap.get(rel.toLowerCase());
    if (matchingNew && matchingNew.rel !== rel) {
      const blocker = findDirCaseBlocker(targetRoot, rel, matchingNew.rel, deletedSet);
      if (blocker) {
        throw new Error(
          `Cannot push case-only directory rename "${rel}" -> "${matchingNew.rel}" upstream because "${blocker}" still lives in the old-cased directory on a case-insensitive filesystem. Rename or remove it upstream first.`,
        );
      }
      caseRenamedOld.add(rel);
      caseRenamedNew.add(matchingNew.rel);
    }
  }

  // Pre-check mismatched-case ancestor directories and --force case-colliding existing files BEFORE mutating upstream!
  const forceCaseReplace = new Map(); // item.rel -> existingCaseRel
  const vacatingUpstream = new Set(deletedSet);
  if (force) {
    for (const item of [...modified, ...added]) {
      if (!exactPathExists(targetRoot, item.rel)) {
        const hit = findCaseInsensitiveMatch(targetRoot, item.rel);
        if (hit && !deletedSet.has(hit)) {
          const hitPath = assertSafeSubpath(targetRoot, hit, "upstream file");
          if (fs.existsSync(hitPath) && fs.lstatSync(hitPath).isFile()) {
            forceCaseReplace.set(item.rel, hit);
            vacatingUpstream.add(hit);
          }
        }
      }
    }
  }
  for (const item of [...modified, ...added]) {
    const existingCase = forceCaseReplace.get(item.rel);
    if (existingCase) {
      const blocker = findDirCaseBlocker(targetRoot, existingCase, item.rel, vacatingUpstream);
      if (blocker) {
        throw new Error(
          `Cannot push "${item.rel}" upstream because "${blocker}" still lives in the old-cased directory on a case-insensitive filesystem. Rename or remove it upstream first.`,
        );
      }
    }
    const badAnc = findMismatchedAncestorDir(targetRoot, item.rel);
    if (badAnc) {
      const synthOld = `${badAnc}/${path.basename(item.rel)}`;
      const blocker = findDirCaseBlocker(targetRoot, synthOld, item.rel, vacatingUpstream);
      if (blocker) {
        throw new Error(
          `Cannot push "${item.rel}" upstream because directory "${badAnc}" already exists with different casing on a case-insensitive filesystem (contains "${blocker}"). Rename or remove it upstream first.`,
        );
      }
    }
  }

  // Pre-check File<->Dir and Dir->File collisions BEFORE mutating any upstream files so failed direct pushes leave upstream untouched!
  if (!force) {
    const findRemainingInDir = (dirAbs, prefixRel) => {
      let entries;
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return null;
      }
      if (entries.length === 0) {
        // Empty subdirectories prevent Dir->File replacement without --force and must fail atomically before mutating!
        return path.basename(dirAbs);
      }
      for (const e of entries) {
        const rel = `${prefixRel}/${e.name}`;
        if (e.isSymbolicLink()) return e.name;
        if (e.isDirectory()) {
          const hit = findRemainingInDir(path.join(dirAbs, e.name), rel);
          if (hit) return hit;
        } else if (!deletedSet.has(rel)) {
          return e.name;
        }
      }
      return null;
    };
    for (const item of [...modified, ...added]) {
      const targetPath = assertSafeSubpath(targetRoot, item.rel, "upstream file");
      assertNoSymlinkSegments(targetRepoDir, targetPath, "upstream file");
      const blockingFile = findBlockingFileAncestor(targetRoot, targetPath);
      if (blockingFile) {
        const rawRelAnc = path.relative(targetRoot, blockingFile).replace(/\\/g, "/");
        const exactRelAnc = exactPathExists(targetRoot, rawRelAnc)
          ? rawRelAnc
          : findCaseInsensitiveMatch(targetRoot, rawRelAnc) || rawRelAnc;
        if (!deletedSet.has(exactRelAnc)) {
          throw new Error(
            `Cannot push "${item.rel}" upstream because "${exactRelAnc}" is currently a regular file. Pass --force to replace it.`,
          );
        }
      }
      if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isDirectory()) {
        const exactDirRel = exactPathExists(targetRoot, item.rel)
          ? item.rel
          : findCaseInsensitiveMatch(targetRoot, item.rel) || item.rel;
        const surviving = findRemainingInDir(targetPath, exactDirRel);
        if (surviving) {
          throw new Error(
            `Cannot replace upstream directory "${item.rel}" with a regular file because it still contains files (e.g. "${surviving}"). Remove them upstream or pass --force.`,
          );
        }
      }
    }
  }

  const isCaseCollisionSwap = (oldRel, newRel) => {
    const o = oldRel.toLowerCase();
    const n = newRel.toLowerCase();
    return o === n || n.startsWith(`${o}/`) || o.startsWith(`${n}/`);
  };
  let hasCaseIndexSwap = false;
  const touchedRepoPaths = new Set();
  const removedDirPrefixes = [];
  for (const rel of deleted) {
    touchedRepoPaths.add(joinSourceRelPath(mount.from, rel));
    if (added.some((a) => isCaseCollisionSwap(rel, a.rel))) {
      hasCaseIndexSwap = true;
      if (upstreamIsGit) {
        const oldRepoRel = joinSourceRelPath(mount.from, rel);
        runGit(["rm", "--cached", "--ignore-unmatch", "--", oldRepoRel], targetRepoDir, { allowFailure: true });
      }
    }
    const targetPath = assertSafeSubpath(targetRoot, rel, "mount.files entry");
    assertNoSymlinkSegments(targetRepoDir, targetPath, "upstream file");
    if (exactPathExists(targetRoot, rel) && fs.lstatSync(targetPath).isFile()) {
      fs.unlinkSync(targetPath);
      removeEmptyParents(path.dirname(targetPath), targetRoot);
    }
  }

  for (const [, existingCase] of forceCaseReplace) {
    hasCaseIndexSwap = true;
    const oldRepoRel = joinSourceRelPath(mount.from, existingCase);
    touchedRepoPaths.add(oldRepoRel);
    if (upstreamIsGit) {
      runGit(["rm", "--cached", "--ignore-unmatch", "--", oldRepoRel], targetRepoDir, { allowFailure: true });
    }
    const existingPath = assertSafeSubpath(targetRoot, existingCase, "upstream file");
    assertNoSymlinkSegments(targetRepoDir, existingPath, "upstream file");
    if (exactPathExists(targetRoot, existingCase) && fs.lstatSync(existingPath).isFile()) {
      fs.unlinkSync(existingPath);
      removeEmptyParents(path.dirname(existingPath), targetRoot);
    }
  }

  for (const item of [...modified, ...added]) {
    const targetPath = assertSafeSubpath(targetRoot, item.rel, "upstream file");
    assertNoSymlinkSegments(targetRepoDir, targetPath, "upstream file");
    touchedRepoPaths.add(joinSourceRelPath(mount.from, item.rel));

    // Guard File -> Dir swap when an ancestor upstream is still a regular file
    const blockingFile = findBlockingFileAncestor(targetRoot, targetPath);
    if (blockingFile) {
      if (force) {
        const rawRelAnc = path.relative(targetRoot, blockingFile).replace(/\\/g, "/");
        const exactRelAnc = exactPathExists(targetRoot, rawRelAnc)
          ? rawRelAnc
          : findCaseInsensitiveMatch(targetRoot, rawRelAnc) || rawRelAnc;
        const ancRepoRel = joinSourceRelPath(mount.from, exactRelAnc);
        touchedRepoPaths.add(ancRepoRel);
        hasCaseIndexSwap = true;
        if (upstreamIsGit) {
          runGit(["rm", "--cached", "--ignore-unmatch", "--", ancRepoRel], targetRepoDir, { allowFailure: true });
        }
        fs.unlinkSync(blockingFile);
        removeEmptyParents(path.dirname(blockingFile), targetRoot);
      } else {
        const relAnc = path.relative(targetRoot, blockingFile).replace(/\\/g, "/");
        throw new Error(
          `Cannot push "${item.rel}" upstream because "${relAnc}" is currently a regular file. Pass --force to replace it.`,
        );
      }
    }

    // Guard Dir -> File swap when target upstream directory still has untracked/excluded files
    if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isDirectory()) {
      const remaining = fs.readdirSync(targetPath);
      if (remaining.length === 0 || force) {
        if (remaining.length > 0 && force) {
          const exactDirRel = exactPathExists(targetRoot, item.rel)
            ? item.rel
            : findCaseInsensitiveMatch(targetRoot, item.rel) || item.rel;
          const dirRepoRel = joinSourceRelPath(mount.from, exactDirRel);
          removedDirPrefixes.push(dirRepoRel);
          hasCaseIndexSwap = true;
          if (upstreamIsGit) {
            runGit(["rm", "-r", "--cached", "--ignore-unmatch", "--", dirRepoRel], targetRepoDir, {
              allowFailure: true,
            });
          }
        }
        fs.rmSync(targetPath, { recursive: true, force: true });
        removeEmptyParents(path.dirname(targetPath), targetRoot);
      } else {
        throw new Error(
          `Cannot replace upstream directory "${item.rel}" with a regular file because it still contains files (e.g. "${remaining[0]}"). Remove them upstream or pass --force.`,
        );
      }
    }

    const srcMode = fs.statSync(path.join(dstRoot, item.rel)).mode;
    const cleanBuf = isBinaryBuffer(item.buf)
      ? item.buf
      : Buffer.from(readCanonicalText(item.buf, item.rel, { stripHeader }), "utf8");
    writeFileAtomic(targetPath, cleanBuf, { mode: srcMode });
    if (!exactPathExists(targetRoot, item.rel)) {
      throw new Error(
        `Cannot push "${item.rel}" upstream: destination filesystem preserved a different path casing.`,
      );
    }
  }

  return {
    hasCaseRenames: caseRenamedOld.size > 0 || hasCaseIndexSwap,
    touchedRepoPaths: [...touchedRepoPaths],
    removedDirPrefixes,
  };
}

function stageExactRepoPaths(repoDir, repoPaths) {
  const unique = [...new Set(repoPaths.filter(Boolean))];
  if (unique.length === 0) return;
  const CHUNK = 100;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const tracked = new Set(
      (runGit(["-c", "core.quotepath=false", "ls-files", "--", ...chunk], repoDir, { allowFailure: true }) ?? "")
        .split(/\r?\n/)
        .filter(Boolean),
    );
    const valid = chunk.filter((p) => tracked.has(p) || exactPathExists(repoDir, p));
    if (valid.length > 0) {
      runGit(["add", "-A", "--", ...valid], repoDir);
    }
  }
}

function isTouchedRepoPath(p, touchedSet, removedDirPrefixes) {
  if (touchedSet.has(p)) return true;
  return removedDirPrefixes.some((d) => p === d || p.startsWith(`${d}/`));
}

/**
 * Pushes local edits made inside a grafted folder cleanly back to the upstream source repo.
 * Uses two-phase pre-validation so multi-mount pushes never partially mutate one mount if another fails.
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
    forcePush = false,
    force = false,
    localOverride = null,
  } = opts;

  if (branch) {
    assertValidBranchName(branch);
  }

  return withRepoLock(cwd, () => {
    const manifest = readManifest(cwd);
    const names = resolveMountNames(manifest, mountName);
    const cacheLockKeys = names.map((n) => getSourceCacheLockKey(cwd, manifest.mounts[n], { mountName: n, localOverride }));

    return withCacheLocks(cacheLockKeys, () => {
    // Phase 1: Validate ALL mounts & compute plans before mutating any upstream file, branch, or remote!
    const plans = [];
    for (const name of names) {
      const mount = manifest.mounts[name];
      const stripHeader = mount.header !== false;
      const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
        mountName: name,
        fetchRemote: true,
        localOverride,
      });

      const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
      assertNoSymlinkSegments(cwd, dstRoot, "mount.to");
      const srcRootCheck = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
      assertNoSymlinkSegments(srcRepoDir, srcRootCheck, "mount.from");
      const lockedFiles = mount.files ?? {};
      const dstExists = fs.existsSync(dstRoot);
      const dstIsDir = dstExists && fs.lstatSync(dstRoot).isDirectory();
      if (!mount.commit && !dstExists) {
        throw new Error(`Refusing to push mount "${name}": mount is uninitialized. Run \`graft pull ${name}\` first.`);
      }
      if (dstExists && !dstIsDir) {
        throw new Error(`Refusing to push mount "${name}": destination "${mount.to}" is not a directory.`);
      }
      if (Object.keys(lockedFiles).length > 0 && !dstIsDir) {
        throw new Error(
          `Refusing to push mount "${name}": destination "${mount.to}" is missing while ${Object.keys(lockedFiles).length} tracked file(s) exist in graft.json. Run \`graft pull ${name}\` to restore it, or \`graft remove ${name}\` to unmount.`,
        );
      }
      const localRelFiles = walkFilteredFiles(dstRoot, mount);
    const localSet = new Set(localRelFiles);

    const modified = [];
    const added = [];
    const deleted = [];
    const conflicted = [];

    for (const rel of localRelFiles) {
      if (isForkedFile(rel, mount)) continue;
      const dstPath = path.join(dstRoot, rel);
      const localBuf = fs.readFileSync(dstPath);
      if (hasConflictMarkers(localBuf)) {
        conflicted.push(rel);
      }
      const localHash = hashCanonicalBuffer(localBuf, rel, { stripHeader });
      const lockedHash = Object.hasOwn(lockedFiles, rel) ? lockedFiles[rel] : null;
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
      const trackedDst = assertSafeSubpath(dstRoot, rel, "mount.files entry");
      assertNoSymlinkSegments(cwd, trackedDst, "mount.files entry");
      if (!matchesPatterns(rel, mount.include, mount.exclude)) continue;
      if (isForkedFile(rel, mount)) continue;
      if (!localSet.has(rel)) {
        deleted.push(rel);
      }
    }

    if (mount.mode === "pull" && !force) {
      throw new Error(
        `Refusing to push mount "${name}": mount is configured as pull-only (mode: "pull") in graft.json. Change "mode" to "both" or pass --force to override.`,
      );
    }

    if (isGitRepo(cwd) && (modified.length > 0 || added.length > 0)) {
      const consumerIgnored = findIgnoredRepoPaths(
        cwd,
        [...modified, ...added].map((i) => joinSourceRelPath(mount.to, i.rel)),
      );
      if (consumerIgnored.length > 0) {
        throw new Error(
          `Cannot push file(s) ignored by consumer .gitignore: ${consumerIgnored.join(", ")}. Exclude them in graft.json or remove them from "${mount.to}".`,
        );
      }
    }

    const noChanges = modified.length === 0 && added.length === 0 && deleted.length === 0;
    if (noChanges) {
      plans.push({
        name,
        mount,
        srcRepoDir,
        isLocalCheckout,
        resolvedVia,
        dstRoot,
        lockedFiles,
        modified,
        added,
        deleted,
        noChanges: true,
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
    const ref = mount.ref || "main";
    const upstreamIsBare = upstreamIsGit && isBareGitRepo(srcRepoDir);
    const currentUpstreamBranch = upstreamIsGit ? getCurrentBranch(srcRepoDir) : null;
    const branchAlreadyCheckedOutHere = Boolean(
      !upstreamIsBare && isLocalCheckout && branch && currentUpstreamBranch === branch,
    );
    const useWorktree = Boolean(
      branch && (effectiveCommitMsg || wantRemotePush) && upstreamIsGit && !branchAlreadyCheckedOutHere,
    );

    if (upstreamIsBare && !useWorktree) {
      throw new Error(
        `Cannot push directly into bare Git repository at ${srcRepoDir}. Pass --branch <name> --commit "<msg>" to push via an isolated worktree.`,
      );
    }

    // Pre-validate remote existence in Phase 1 (ensures --dry-run and multi-mount atomicity!)
    if (wantRemotePush && upstreamIsGit && !hasRemote(srcRepoDir, "origin")) {
      throw new Error(
        `Upstream repo at ${srcRepoDir} has no "origin" remote to push${branch ? ` branch "${branch}"` : ""}.`,
      );
    }

    // Pre-validate direct push without --branch: never silently overwrite an unrelated checked-out branch or detached HEAD!
    const refBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    const upstreamDefaultBranch = upstreamIsGit ? detectDefaultBranch({ localDir: srcRepoDir }) : null;
    const isProtectedTargetBranch = Boolean(
      !branch ||
        branch === refBranch ||
        PROTECTED_BRANCH_NAMES.has(branch) ||
        (upstreamDefaultBranch && branch === upstreamDefaultBranch),
    );
    if (forcePush && isProtectedTargetBranch) {
      throw new Error(
        `Refusing to --force-push protected or tracked branch "${branch || refBranch}". Use a dedicated feature/PR branch (e.g. --branch graft/fix-${name}) instead.`,
      );
    }
    if (branch && upstreamIsGit) {
      const hasLocalTag = Boolean(resolveRefCommit(srcRepoDir, `refs/tags/${branch}`));
      const hasRemoteTag =
        !hasLocalTag &&
        wantRemotePush &&
        hasRemote(srcRepoDir, "origin") &&
        Boolean(
          (runGit(["ls-remote", "--tags", "origin", `refs/tags/${branch}`], srcRepoDir, { allowFailure: true }) || "").trim(),
        );
      if (hasLocalTag || hasRemoteTag) {
        throw new Error(
          `Refusing to push branch "${branch}": a Git tag with the same name already exists in upstream (ambiguous ref). Choose a different --branch name.`,
        );
      }
    }
    if (!branch && upstreamIsGit) {
      if (!currentUpstreamBranch || currentUpstreamBranch === "HEAD") {
        throw new Error(
          `Upstream checkout at ${srcRepoDir} is on detached HEAD. Checkout "${refBranch}" first, or push to an isolated PR branch (\`graft push ${name} --branch graft/fix-${name} --commit "..."\`).`,
        );
      }
      if (currentUpstreamBranch !== refBranch && !force) {
        throw new Error(
          `Upstream checkout at ${srcRepoDir} is on branch "${currentUpstreamBranch}", not mount ref "${ref}". Checkout "${refBranch}", pass --branch ${currentUpstreamBranch}, or push to an isolated PR branch (\`--branch graft/fix-${name} --commit "..."\`).`,
        );
      }
    }

    // Pre-validate dirty direct checkout before mutating anything (runs on --dry-run too so dry-run never lies!)
    if (!useWorktree && upstreamIsGit) {
      const subPath = mount.from === "." ? undefined : mount.from;
      const dirtyScope = branch ? getRepoDirtyFiles(srcRepoDir) : getRepoDirtyFiles(srcRepoDir, subPath);
      if (dirtyScope.length > 0 && !force) {
        if (branchAlreadyCheckedOutHere) {
          throw new Error(
            `Branch "${branch}" is currently checked out with uncommitted changes at ${srcRepoDir}. Commit/stash them, or push to a separate PR branch (e.g. \`graft push ${name} --branch graft/fix-${name} --commit "..."\`).`,
          );
        }
        if (branch) {
          throw new Error(
            `Upstream checkout at ${srcRepoDir} has uncommitted changes. Pass --commit "<msg>" so graft can commit cleanly inside an isolated worktree without touching your working directory.`,
          );
        }
        throw new Error(
          `Upstream checkout at ${srcRepoDir} has uncommitted changes in "${mount.from}". Commit/stash them, push via an isolated PR branch (\`--branch graft/fix-${name} --commit "..."\`), or pass --force to overwrite.`,
        );
      }

      // Phase 1 pre-check: direct `--commit` with case-only renames, case-changing File<->Dir swaps,
      // or `--force` case-colliding added files cannot use `git commit --only` on APFS/NTFS,
      // so fail fast BEFORE mutating upstream disk/index if unrelated files are staged!
      if (effectiveCommitMsg) {
        const willHaveCaseRenames =
          deleted.some((d) => {
            const dl = d.toLowerCase();
            return added.some((a) => {
              const al = a.rel.toLowerCase();
              return dl === al || al.startsWith(`${dl}/`) || dl.startsWith(`${al}/`);
            });
          }) ||
          (force &&
            fs.existsSync(srcRootCheck) &&
            [...modified, ...added].some((a) => {
              const targetCheck = assertSafeSubpath(srcRootCheck, a.rel, "upstream file");
              return (
                (!exactPathExists(srcRootCheck, a.rel) && Boolean(findCaseInsensitiveMatch(srcRootCheck, a.rel))) ||
                Boolean(findBlockingFileAncestor(srcRootCheck, targetCheck)) ||
                (fs.existsSync(targetCheck) &&
                  fs.lstatSync(targetCheck).isDirectory() &&
                  fs.readdirSync(targetCheck).length > 0)
              );
            }));
        if (willHaveCaseRenames) {
          const plannedTouched = new Set([
            ...modified.map((i) => joinSourceRelPath(mount.from, i.rel)),
            ...added.map((i) => joinSourceRelPath(mount.from, i.rel)),
            ...deleted.map((r) => joinSourceRelPath(mount.from, r)),
          ]);
          const allStaged = (
            runGit(["-c", "core.quotepath=false", "diff", "--cached", "--name-only"], srcRepoDir, {
              allowFailure: true,
            }) ?? ""
          )
            .split(/\r?\n/)
            .filter(Boolean);
          const unrelatedStaged = allStaged.filter((p) => !plannedTouched.has(p));
          if (unrelatedStaged.length > 0) {
            throw new Error(
              `Cannot commit case-only renames in "${mount.from}" while unrelated files are staged (${unrelatedStaged.join(", ")}). Unstage them or push via an isolated PR branch (\`--branch graft/fix-${name} --commit "..."\`).`,
            );
          }
        }
        // Fail fast BEFORE mutating disk if upstream `.gitignore` blocks any newly pushed file on direct push!
        const directIgnored = findIgnoredRepoPaths(
          srcRepoDir,
          [...modified, ...added].map((i) => joinSourceRelPath(mount.from, i.rel)),
        );
        if (directIgnored.length > 0) {
          throw new Error(
            `Cannot push file(s) ignored by upstream .gitignore: ${directIgnored.join(", ")}. Update upstream .gitignore or exclude them in graft.json.`,
          );
        }
      }
    }

    // Compute unified baseRef once so Phase 1 validation and Phase 2 worktree creation ALWAYS agree on the exact commit!
    if (wantRemotePush && isLocalCheckout && upstreamIsGit && hasRemote(srcRepoDir, "origin")) {
      fetchRemoteBranchIfExists(srcRepoDir, refBranch);
    }
    const trackedCleanRef =
      upstreamIsGit && isLocalCheckout
        ? inspectLocalCheckoutState(srcRepoDir, mount).cleanRef || "HEAD"
        : "HEAD";
    let worktreeBaseRef = null;
    let existingPrBranchRef = null;
    if (branch && upstreamIsGit) {
      const remoteExistingBranch = wantRemotePush ? fetchRemoteBranchIfExists(srcRepoDir, branch) : null;
      // Only consult local refs/heads/<branch> for real local checkouts; remote cache (~/.cache/graft) uses origin as sole source of truth!
      const localExistingBranch =
        isLocalCheckout && resolveRefCommit(srcRepoDir, `refs/heads/${branch}`) ? `refs/heads/${branch}` : null;
      if (remoteExistingBranch && localExistingBranch) {
        const remoteSha = resolveRefCommit(srcRepoDir, remoteExistingBranch);
        const localSha = resolveRefCommit(srcRepoDir, localExistingBranch);
        if (remoteSha === localSha || isAncestorCommit(srcRepoDir, localSha, remoteSha)) {
          existingPrBranchRef = remoteExistingBranch;
        } else if (isAncestorCommit(srcRepoDir, remoteSha, localSha)) {
          // Local branch has unpushed commits ahead of origin/<branch>: preserve them!
          existingPrBranchRef = localExistingBranch;
        } else if (force && !isProtectedTargetBranch) {
          existingPrBranchRef = remoteExistingBranch;
        } else {
          throw new Error(
            `Refusing to push mount "${name}": local branch "${branch}" and "origin/${branch}" have diverged${isProtectedTargetBranch ? " (protected branch cannot be reset with --force)" : ""}. Reconcile them in ${srcRepoDir}${isProtectedTargetBranch ? "" : " or pass --force"}.`,
          );
        }
      } else {
        existingPrBranchRef = remoteExistingBranch || localExistingBranch;
      }
      if (useWorktree) {
        worktreeBaseRef = existingPrBranchRef || trackedCleanRef || "HEAD";
      }
    }

    // Direct (non-worktree) push: fail fast in Phase 1 if origin/<targetBranch> is ahead or diverged
    // (even on local-only push!) so we NEVER commit onto stale local HEAD and diverge/revert pulled files!
    if (!useWorktree && upstreamIsGit && (wantRemotePush || !force)) {
      const directTargetBranch = branch || currentUpstreamBranch;
      const remoteDirectRef = directTargetBranch
        ? wantRemotePush
          ? fetchRemoteBranchIfExists(srcRepoDir, directTargetBranch)
          : resolveRefCommit(srcRepoDir, `refs/remotes/origin/${directTargetBranch}`)
            ? `refs/remotes/origin/${directTargetBranch}`
            : null
        : null;
      if (remoteDirectRef) {
        const remoteSha = resolveRefCommit(srcRepoDir, remoteDirectRef);
        const localSha = resolveRefCommit(srcRepoDir, `refs/heads/${directTargetBranch}`) || getHeadCommit(srcRepoDir);
        if (remoteSha && localSha && remoteSha !== localSha && !isAncestorCommit(srcRepoDir, remoteSha, localSha)) {
          throw new Error(
            `Refusing to push directly to "${directTargetBranch}": "origin/${directTargetBranch}" has commits not present in local checkout ${srcRepoDir}. Pull/rebase "${directTargetBranch}" first or push via an isolated PR branch (\`--branch graft/fix-${name} --commit "..."\`).`,
          );
        }
      }
    }

    // Pre-validate stale upstream files against BOTH tracked ref AND any existing target/PR branch (runs on --dry-run too!)
    // For direct non-worktree push, upstreamHeadBeforePush MUST be the actual checked-out HEAD parent commit;
    // for isolated worktree push, resolve against the actual worktree/tracked ref commit (even when --force is passed!).
    let upstreamHeadBeforePush =
      (upstreamIsGit &&
        (useWorktree
          ? resolveRefCommit(srcRepoDir, worktreeBaseRef || trackedCleanRef) || getHeadCommit(srcRepoDir)
          : getHeadCommit(srcRepoDir))) ||
      "local";
    if (!force) {
      withReadableSourceDir(srcRepoDir, mount, { isLocalCheckout, fromLocal: false }, (cleanBaseDir) => {
        if (useWorktree) {
          upstreamHeadBeforePush = getHeadCommit(cleanBaseDir) || upstreamHeadBeforePush;
        }
        const stale = findStaleUpstreamFiles(cleanBaseDir, mount, lockedFiles, modified, added, deleted);
        if (stale.length > 0) {
          throw new Error(
            `Refusing to push mount "${name}": upstream has newer changes in ${stale.join(", ")} since your last pull. Run \`graft pull ${name}\` to sync/merge first, or pass --force to push your local state upstream (required after modify/delete conflicts).`,
          );
        }
      });

      // Also protect external/teammate commits on an existing target/PR branch (both worktree and direct checkout)!
      if (existingPrBranchRef) {
        const prTip = resolveRefCommit(srcRepoDir, existingPrBranchRef);
        const lastOurs = getLastPushedBranchCommit(cwd, name, branch);
        // If `lastOurs` is an ancestor of `prTip` and NO commit between them touched `mount.from`
        // (e.g. another mount stacked its commit on the same PR branch), skip false external-commit refusal!
        const untouchedSinceOurs =
          Boolean(prTip && lastOurs) &&
          (prTip === lastOurs ||
            (isAncestorCommit(srcRepoDir, lastOurs, prTip) &&
              (runGit(["diff", "--name-only", lastOurs, prTip, "--", mount.from], srcRepoDir, {
                allowFailure: true,
              }) ?? "").trim() === ""));
        if (prTip && !untouchedSinceOurs) {
          withTempWorktree(srcRepoDir, { ref: existingPrBranchRef }, (prWtDir) => {
            const prStale = findStaleUpstreamFiles(prWtDir, mount, lockedFiles, modified, added, deleted);
            if (prStale.length > 0) {
              throw new Error(
                `Refusing to push mount "${name}": branch "${branch}" has external commits modifying ${prStale.join(", ")}. Pull/merge those changes or pass --force to overwrite.`,
              );
            }
          });
        }
      }
    }

    plans.push({
      name,
      mount,
      srcRepoDir,
      isLocalCheckout,
      resolvedVia,
      dstRoot,
      lockedFiles,
      modified,
      added,
      deleted,
      noChanges: false,
      upstreamIsGit,
      wantRemotePush,
      effectiveCommitMsg,
      branchAlreadyCheckedOutHere,
      currentUpstreamBranch,
      trackedCleanRef,
      useWorktree,
      worktreeBaseRef,
      upstreamHeadBeforePush,
    });
  }

  // Phase 2: Execute validated plans (stacking commits cleanly when multiple mounts share one upstream repo + branch!)
  const advancedBranchBase = new Map();
  const results = [];
  for (const plan of plans) {
    const {
      name,
      mount,
      srcRepoDir,
      isLocalCheckout,
      resolvedVia,
      dstRoot,
      lockedFiles,
      modified,
      added,
      deleted,
      noChanges,
    } = plan;

    if (noChanges) {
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

    const {
      upstreamIsGit,
      wantRemotePush,
      effectiveCommitMsg,
      branchAlreadyCheckedOutHere,
      currentUpstreamBranch,
      trackedCleanRef,
      useWorktree,
      worktreeBaseRef,
      upstreamHeadBeforePush,
    } = plan;
    const stripHeader = mount.header !== false;

    let nextCommit = getHeadCommit(srcRepoDir) || "local";
    let didCommit = false;
    let remotePushed = false;
    let remoteUpToDate = false;
    let prUrl = null;
    const ref = mount.ref || "main";
    const refBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    const upstreamDefaultBranch = upstreamIsGit ? detectDefaultBranch({ localDir: srcRepoDir }) : null;
    const isProtectedBranch =
      !branch ||
      branch === refBranch ||
      PROTECTED_BRANCH_NAMES.has(branch) ||
      Boolean(upstreamDefaultBranch && branch === upstreamDefaultBranch);
    const allowForcePushBranch = Boolean(forcePush && branch && !isProtectedBranch);
    const branchKey = branch ? `${path.resolve(srcRepoDir)}:${branch}` : null;

    if (useWorktree) {
      const baseRef = (branchKey && advancedBranchBase.get(branchKey)) || worktreeBaseRef || "HEAD";
      withTempWorktree(srcRepoDir, { ref: baseRef, branch }, (wtDir) => {
        const wtSrcRoot = assertSafeSubpath(wtDir, mount.from, "mount.from", { allowRoot: true });
        const { touchedRepoPaths } = applyPushDelta(wtDir, wtSrcRoot, dstRoot, mount, modified, added, deleted, {
          upstreamIsGit: true,
          force,
        });
        const wtIgnored = findIgnoredRepoPaths(
          wtDir,
          [...modified, ...added].map((i) => joinSourceRelPath(mount.from, i.rel)),
        );
        if (wtIgnored.length > 0) {
          throw new Error(
            `Cannot push file(s) ignored by upstream .gitignore: ${wtIgnored.join(", ")}. Update upstream .gitignore or exclude them in graft.json.`,
          );
        }
        stageExactRepoPaths(wtDir, touchedRepoPaths);
        const stagedList = (
          runGit(["-c", "core.quotepath=false", "diff", "--cached", "--name-only"], wtDir, { allowFailure: true }) ?? ""
        )
          .split(/\r?\n/)
          .filter(Boolean);
        if (stagedList.length > 0) {
          const authorEnv = resolveCommitAuthorEnv(wtDir, cwd);
          runGit(["commit", "-m", effectiveCommitMsg], wtDir, { env: authorEnv });
          didCommit = true;
        }
        nextCommit = getHeadCommit(wtDir) || nextCommit;
        if (branchKey && nextCommit && nextCommit !== "local") {
          advancedBranchBase.set(branchKey, nextCommit);
        }
        if (wantRemotePush) {
          if (!hasRemote(wtDir, "origin")) {
            throw new Error(`Upstream repo at ${srcRepoDir} has no "origin" remote to push branch "${branch}".`);
          }
          let skipIdenticalRemote = false;
          if (allowForcePushBranch) {
            const fetchedRemote = runGit(["fetch", "origin", `refs/heads/${branch}`], wtDir, { allowFailure: true });
            if (fetchedRemote !== null) {
              const localTree = runGit(["rev-parse", "HEAD^{tree}"], wtDir, { allowFailure: true });
              const remoteTree = runGit(["rev-parse", "FETCH_HEAD^{tree}"], wtDir, { allowFailure: true });
              if (localTree && remoteTree && localTree === remoteTree) {
                skipIdenticalRemote = true;
              }
            }
          }
          if (skipIdenticalRemote) {
            remotePushed = false;
            remoteUpToDate = true;
          } else {
            const pushArgs = allowForcePushBranch ? ["push", "--force", "-u", "origin", branch] : ["push", "-u", "origin", branch];
            runGit(pushArgs, wtDir);
            remotePushed = true;
          }
          prUrl = formatPrUrl(getRemoteUrl(wtDir, "origin"), branch);
        }
      });
    } else {
      if (upstreamIsGit && branch && !branchAlreadyCheckedOutHere) {
        if (resolveRefCommit(srcRepoDir, `refs/heads/${branch}`)) {
          runGit(["checkout", branch], srcRepoDir);
        } else {
          // Always branch off trackedCleanRef (mount.ref), never an unrelated checked-out feature branch!
          runGit(["checkout", "-b", branch, trackedCleanRef || "HEAD"], srcRepoDir);
        }
      }

      const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
      const { hasCaseRenames, touchedRepoPaths, removedDirPrefixes } = applyPushDelta(
        srcRepoDir,
        srcRoot,
        dstRoot,
        mount,
        modified,
        added,
        deleted,
        {
          upstreamIsGit,
          force,
        },
      );

      if (effectiveCommitMsg && upstreamIsGit) {
        const directIgnored = findIgnoredRepoPaths(
          srcRepoDir,
          [...modified, ...added].map((i) => joinSourceRelPath(mount.from, i.rel)),
        );
        if (directIgnored.length > 0) {
          throw new Error(
            `Cannot push file(s) ignored by upstream .gitignore: ${directIgnored.join(", ")}. Update upstream .gitignore or exclude them in graft.json.`,
          );
        }
        stageExactRepoPaths(srcRepoDir, touchedRepoPaths);
        const touchedSet = new Set(touchedRepoPaths);
        const allStaged = (
          runGit(["-c", "core.quotepath=false", "diff", "--cached", "--name-only"], srcRepoDir, {
            allowFailure: true,
          }) ?? ""
        )
          .split(/\r?\n/)
          .filter(Boolean);
        const stagedTouched = allStaged.filter((p) => isTouchedRepoPath(p, touchedSet, removedDirPrefixes));
        const unrelatedStaged = allStaged.filter((p) => !isTouchedRepoPath(p, touchedSet, removedDirPrefixes));
        if (stagedTouched.length > 0) {
          const authorEnv = resolveCommitAuthorEnv(srcRepoDir, cwd);
          if (unrelatedStaged.length === 0) {
            // Exact touched paths are the ONLY staged items in the index -> commits cleanly (including case renames & swaps)
            // without ever sweeping in untracked/excluded files inside mount.from!
            runGit(["commit", "-m", effectiveCommitMsg], srcRepoDir, { env: authorEnv });
            didCommit = true;
          } else if (hasCaseRenames) {
            throw new Error(
              `Cannot commit case-only renames in "${mount.from}" while unrelated files are staged (${unrelatedStaged.join(", ")}). Unstage them or push via an isolated PR branch (\`--branch graft/fix-${name} --commit "..."\`).`,
            );
          } else {
            // Unrelated files are staged -> commit ONLY the exact graft-touched paths via `--only`!
            runGit(["commit", "--only", "-m", effectiveCommitMsg, "--", ...stagedTouched], srcRepoDir, {
              env: authorEnv,
            });
            didCommit = true;
          }
        }
        nextCommit = getHeadCommit(srcRepoDir) || nextCommit;
        if (branchKey && nextCommit && nextCommit !== "local") {
          advancedBranchBase.set(branchKey, nextCommit);
        }
      }
      if (wantRemotePush && upstreamIsGit) {
        const targetBranch = branch || getCurrentBranch(srcRepoDir);
        runGit(["push", "-u", "origin", targetBranch], srcRepoDir);
        remotePushed = true;
        prUrl = formatPrUrl(getRemoteUrl(srcRepoDir, "origin"), targetBranch);
      }
    }

    const pushedToTrackedRef = (!branch && currentUpstreamBranch === refBranch) || branch === refBranch;
    const shouldUpdateLock = !upstreamIsGit || (pushedToTrackedRef && Boolean(effectiveCommitMsg) && didCommit);

    if (branch && effectiveCommitMsg && didCommit && upstreamIsGit && nextCommit && nextCommit !== "local") {
      recordPushedBranchCommit(cwd, name, branch, nextCommit);
    }

    if (shouldUpdateLock) {
      const nextLocked = Object.assign(Object.create(null), lockedFiles);
      for (const item of [...modified, ...added]) {
        nextLocked[item.rel] = item.hash;
        if (stripHeader && !isBinaryBuffer(item.buf)) {
          const dstPath = path.join(dstRoot, item.rel);
          const dstMode = fs.statSync(dstPath).mode;
          const cleanText = readCanonicalText(item.buf, item.rel, { stripHeader });
          writeFileAtomic(dstPath, formatForDest(Buffer.from(cleanText, "utf8"), item.rel, mount, nextCommit), {
            mode: dstMode,
          });
        }
      }
      for (const rel of deleted) {
        delete nextLocked[rel];
      }
      if (!upstreamIsGit || !mount.commit || mount.commit === upstreamHeadBeforePush) {
        mount.commit = nextCommit;
        if (mount.fileCommits) {
          const fc = Object.assign(Object.create(null), mount.fileCommits);
          for (const item of [...modified, ...added]) delete fc[item.rel];
          for (const rel of deleted) delete fc[rel];
          for (const [k, v] of Object.entries(fc)) {
            if (!Object.hasOwn(nextLocked, k) || v === nextCommit) delete fc[k];
          }
          if (Object.keys(fc).length > 0) mount.fileCommits = fc;
          else delete mount.fileCommits;
        }
      } else {
        const fc = Object.assign(Object.create(null), mount.fileCommits ?? {});
        for (const item of [...modified, ...added]) {
          if (nextCommit && nextCommit !== "local" && nextCommit !== mount.commit) {
            fc[item.rel] = nextCommit;
          }
        }
        for (const rel of deleted) {
          delete fc[rel];
        }
        if (Object.keys(fc).length > 0) {
          mount.fileCommits = fc;
        } else {
          delete mount.fileCommits;
        }
      }
      mount.files = nextLocked;
      writeManifest(cwd, manifest);
    }

    results.push({
      name,
      pushed: modified.map((x) => x.rel),
      added: added.map((x) => x.rel),
      deleted,
      branch: upstreamIsGit ? branch : null,
      commit: nextCommit,
      committed: didCommit,
      remotePushed,
      remoteUpToDate,
      prUrl,
      isolatedWorktree: useWorktree,
      pushedToTrackedRef,
      resolvedVia,
    });
  }

  return results;
    });
  });
}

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
      if (hasConflictMarkers(buf)) {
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
