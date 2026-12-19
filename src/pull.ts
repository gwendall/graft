import fs from "node:fs";
import path from "node:path";
import { pruneDeadStaleLocks } from "./cache.js";
import { diffExportedSymbols, getUpstreamChangelog } from "./changelog.js";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  exactPathExists,
  findBlockingFileAncestor,
  findCaseInsensitiveMatch,
  findDirCaseBlocker,
  findMismatchedAncestorDir,
  isFileRepoUrl,
  isLocalRepoPath,
  joinSourceRelPath,
  matchesPatterns,
  normalizePosixRel,
  removeEmptyParents,
  writeFileAtomic,
} from "./files.js";
import {
  assertSafeGitRef,
  assertSafeRepoSpec,
  detectDefaultBranch,
  detectRepoSlug,
  ensureCommitAvailable,
  getFileAtCommit,
  getSourceCacheLockKey,
  isGitRepo,
  resolveSourceRepo,
  threeWayMerge,
  withCacheLocks,
  withGraftSession,
  withRepoLock,
} from "./git.js";
import {
  readRepoLocalLinks,
  removeRepoLocalLink,
  resolveLocalLink,
  setRepoLocalLink,
  writeRepoLocalLinks,
} from "./links.js";
import { manifestPath, readManifest, writeManifest } from "./manifest.js";
import {
  hasConflictMarkers,
  hasExpectedProvenanceHeader,
  hashCanonicalBuffer,
  isBinaryBuffer,
} from "./provenance.js";
import { checkPeerDependencies, readSourceManifestFromSource } from "./source-manifest.js";
import {
  assertNoManifestOverlaps,
  assertNoMountOverlap,
  assertValidMountName,
  formatForDest,
  readCanonicalText,
  resolveMountNames,
  withReadableSource,
} from "./sync-helpers.js";
import type { AddMountOptions, PullMountOptions, PullMountResult } from "./types.js";

/**
 * Registers a new source mount in `graft.json` and immediately pulls it.
 */
export function addMount(cwd: string, opts: AddMountOptions): PullMountResult[] {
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
  const repoIsLocalPath = Boolean(repo && isLocalRepoPath(repo));
  if (repo) {
    if (repoIsLocalPath) {
      if (typeof repo !== "string" || repo.trim().length === 0 || repo.includes("\0")) {
        throw new Error(`Unsafe repo path "${String(repo)}".`);
      }
    } else {
      assertSafeRepoSpec(repo);
    }
  }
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

    // If caller passed a local filesystem path in `repo`, store it privately in `.graft.local.json`
    // and derive a portable repo slug so machine paths never leak into committed `graft.json`.
    if (local && repoIsLocalPath && repo && path.resolve(cwd, local) !== path.resolve(cwd, repo)) {
      throw new Error(
        `Conflicting local paths passed in both --repo ("${repo}") and --local ("${local}"). Pass a portable repo slug for --repo (e.g. owner/repo) alongside --local.`,
      );
    }
    const effectiveLocal = local || (repoIsLocalPath ? repo : null);
    const absLocal = effectiveLocal ? path.resolve(cwd, effectiveLocal) : null;
    if (absLocal && !fs.existsSync(absLocal)) {
      throw new Error(`Local upstream path does not exist: ${absLocal}`);
    }

    let resolvedRepo: string | null = repoIsLocalPath ? null : (repo ?? null);
    if (!resolvedRepo && absLocal) {
      const detectedSlug = isGitRepo(absLocal) ? detectRepoSlug(absLocal) : null;
      const safeSlug =
        detectedSlug && !isLocalRepoPath(detectedSlug) && !isFileRepoUrl(detectedSlug) && !/\s/.test(detectedSlug)
          ? detectedSlug
          : null;
      const fallbackSlug = path
        .basename(absLocal)
        .replace(/\s+/g, "-")
        .replace(/^-+/, "");
      resolvedRepo = safeSlug || fallbackSlug || "local-repo";
    }
    const finalRepo = resolvedRepo || "local-repo";

    const detectedLocalDir =
      absLocal ||
      resolveLocalLink(cwd, name, { repo: finalRepo })?.dir ||
      null;
    const resolvedRef =
      ref || detectDefaultBranch({ localDir: detectedLocalDir, repoSpec: finalRepo }) || "main";

    try {
      if (effectiveLocal) {
        setRepoLocalLink(cwd, name, effectiveLocal);
      }

      manifest.mounts[name] = {
        repo: finalRepo,
        ...(saveLocal && effectiveLocal ? { local: effectiveLocal } : {}),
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
export function removeMount(
  cwd: string,
  mountName: string,
  { deleteFiles = false }: { deleteFiles?: boolean } = {},
): { name: string; to: string; deletedFiles: number } {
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
      const toUnlink: Array<{ rel: string; fp: string }> = [];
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
interface InternalPullOptions extends PullMountOptions {
  initialAdd?: boolean;
}

export function pullMount(cwd: string, mountName?: string | null, opts?: PullMountOptions): PullMountResult[];
export function pullMount(cwd: string, opts: PullMountOptions): PullMountResult[];
export function pullMount(
  cwd: string,
  mountNameOrOpts: string | PullMountOptions | null = null,
  maybeOpts: PullMountOptions = {},
): PullMountResult[] {
  return withGraftSession(() => {
    pruneDeadStaleLocks();
    return withRepoLock(cwd, () => pullMountInternal(cwd, mountNameOrOpts, maybeOpts));
  });
}

function pullMountInternal(
  cwd: string,
  mountNameOrOpts: string | InternalPullOptions | null = null,
  maybeOpts: InternalPullOptions = {},
): PullMountResult[] {
  const isOptsSecond = mountNameOrOpts !== null && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts: InternalPullOptions = isOptsSecond ? mountNameOrOpts : maybeOpts;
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
  const results: PullMountResult[] = [];

  for (const name of names) {
    const mount = manifest.mounts[name];
    const cacheLockKey = getSourceCacheLockKey(cwd, mount, { mountName: name, localOverride });
    const mountResult = withCacheLocks([cacheLockKey], () => {
      const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
        mountName: name,
        fetchRemote,
        fromLocal,
        localOverride,
      });

      return withReadableSource(
        srcRepoDir,
        mount,
        { isLocalCheckout, fromLocal },
        (source, sourceNote) => {
          const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
          assertNoSymlinkSegments(cwd, dstRoot, "mount.to");

          if (!source.exists) {
            throw new Error(`Source folder does not exist or is not a directory for mount "${name}": ${source.srcLabel}`);
          }

          const upstreamCommit = source.commit || "local";
          const prevCommit = mount.commit ?? null;
          const prevFiles: Record<string, string> = mount.files ?? {};
          const prevFileCommits: Record<string, string> = mount.fileCommits ?? Object.create(null);
          const sourceManifest = readSourceManifestFromSource(source);
          if (
            initialAdd &&
            sourceManifest?.defaultExclude &&
            sourceManifest.defaultExclude.length > 0 &&
            (!mount.exclude || mount.exclude.length === 0)
          ) {
            mount.exclude = [...sourceManifest.defaultExclude];
          }
          const upstreamRelFiles =
            initialAdd && sourceManifest?.defaultExclude?.length
              ? source.files.filter((rel) => matchesPatterns(rel, mount.include, mount.exclude))
              : source.files;
          const upstreamSet = new Set(upstreamRelFiles);
          const exportDiffInputs: Array<{ rel: string; beforeText: string | null; afterText: string | null }> = [];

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
              const upHash = hashCanonicalBuffer(source.readFile(rel), rel, { stripHeader });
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

          const updated: string[] = [];
          const merged: string[] = [];
          const conflicts: string[] = [];
          const keptLocal: string[] = [];
          const removed: string[] = [];
          const nextFiles: Record<string, string> = Object.create(null);
          const nextFileCommits: Record<string, string> = Object.create(null);
          const ensuredBaseCommits = new Set<string>();
          let hasDeferredConflict = false;

          // Step 1: Pre-validate ALL case-only renames (`Foo.ts` -> `foo.ts` and `Components/*` -> `components/*`)
          // BEFORE moving any files, and stage with atomic rollback on error!
          const upstreamLowerMap = new Map<string, string>();
          for (const rel of upstreamRelFiles) {
            const lower = rel.toLowerCase();
            if (!upstreamLowerMap.has(lower)) upstreamLowerMap.set(lower, rel);
          }
          const effectivePrevFiles: Record<string, string> = Object.assign(Object.create(null), prevFiles);
          const effectivePrevFileCommits: Record<string, string> = Object.assign(Object.create(null), prevFileCommits);
          const caseRenamedOldPaths = new Set<string>();
          const caseRenamedFrom = new Map<string, string>();
          const blockedCaseRenames = new Map<string, string>(); // newRel -> oldRel
          const caseRenamePlans: Array<{ oldRel: string; newRel: string; oldDst: string; newDst: string }> = [];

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
              if (!force && hasConflictMarkers(oldLocalBuf, oldRel)) {
                blockedCaseRenames.set(newRel, oldRel);
                caseRenamedOldPaths.add(oldRel);
                continue;
              }
              if (!force) {
                const newUpBuf = source.readFile(newRel);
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
            if (!force && hasConflictMarkers(buf, rel)) continue;
            const lh = hashCanonicalBuffer(buf, rel, { stripHeader });
            if (lh === prevFiles[rel] || force) {
              vacatingSet.add(rel);
            }
          }

          // Filter out directory-case renames that are blocked by an untracked or kept-local sibling on APFS/NTFS
          const readyCaseRenames: Array<{ oldRel: string; newRel: string; oldDst: string; newDst: string }> = [];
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
          const stagedCaseRenames: Array<{
            oldRel: string;
            newRel: string;
            oldDst: string;
            newDst: string;
            tmpDst: string;
            restored: boolean;
          }> = [];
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
              if (hasConflictMarkers(localBuf, rel) && !force) {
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
                if (!isBinaryBuffer(localBuf)) {
                  exportDiffInputs.push({
                    rel,
                    beforeText: readCanonicalText(localBuf, rel, { stripHeader }),
                    afterText: null,
                  });
                }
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
              const oldRel = blockedCaseRenames.get(rel)!;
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

            const dstPath = assertSafeSubpath(dstRoot, rel, "destination file");
            assertNoSymlinkSegments(cwd, dstPath, "destination file");
            const srcMode = source.getMode(rel);
            const upBuf = source.readFile(rel);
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
              if (!isBinaryBuffer(upBuf)) {
                exportDiffInputs.push({
                  rel,
                  beforeText: null,
                  afterText: readCanonicalText(upBuf, rel, { stripHeader }),
                });
              }
              nextFiles[rel] = upHash;
              nextFileCommits[rel] = upstreamCommit;
              if (!updated.includes(rel)) updated.push(rel);
              continue;
            }

            const localBuf = fs.readFileSync(dstPath);

            if (hasConflictMarkers(localBuf, rel) && !force) {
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
              const needsEmptyClear = upBuf.length === 0 && localBuf.length > 0;
              const needsHeaderStamp =
                needsEmptyClear ||
                (mount.header !== false &&
                  !isBinaryBuffer(upBuf) &&
                  (wasCaseRenamed ||
                    !hasExpectedProvenanceHeader(localBuf.toString("utf8"), rel, {
                      repo: mount.repo,
                      sourceRelPath: joinSourceRelPath(mount.from, rel),
                    })));
              if (needsHeaderStamp) {
                writeFileAtomic(dstPath, formatForDest(upBuf, rel, mount, upstreamCommit), { mode: srcMode });
              } else if (process.platform !== "win32") {
                try {
                  const dstMode = fs.statSync(dstPath).mode;
                  if ((srcMode & 0o111) !== (dstMode & 0o111)) {
                    fs.chmodSync(dstPath, srcMode & 0o777);
                  }
                } catch {
                  // ignore chmod failures on restricted filesystems
                }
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
              if (!isBinaryBuffer(upBuf) && !isBinaryBuffer(localBuf)) {
                exportDiffInputs.push({
                  rel,
                  beforeText: readCanonicalText(localBuf, rel, { stripHeader }),
                  afterText: readCanonicalText(upBuf, rel, { stripHeader }),
                });
              }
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
              exportDiffInputs.push({ rel, beforeText: oursText, afterText: m.content });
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
          const sparseCommits: Record<string, string> = Object.create(null);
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
          const peerDependencies = checkPeerDependencies(cwd, mount.to, sourceManifest?.peerDependencies, {
            peerDepsFrom: mount.peerDepsFrom,
          });
          const changelog =
            prevCommit && prevCommit !== upstreamCommit
              ? getUpstreamChangelog(srcRepoDir, prevCommit, upstreamCommit, mount.from)
              : [];
          const exportDiff = diffExportedSymbols(exportDiffInputs);
          return {
            name,
            commit: upstreamCommit,
            ...(prevCommit ? { previousCommit: prevCommit } : {}),
            resolvedVia,
            sourceNote,
            updated,
            merged,
            conflicts,
            keptLocal,
            removed,
            ...(sourceManifest ? { sourceManifest } : {}),
            ...(peerDependencies.length > 0 ? { peerDependencies } : {}),
            ...(changelog.length > 0 ? { changelog } : {}),
            ...(exportDiff.added.length > 0 || exportDiff.removed.length > 0 ? { exportDiff } : {}),
          };
        },
      );
    });

    writeManifest(cwd, manifest);
    results.push(mountResult);
  }

  return results;
}
