import fs from "node:fs";
import path from "node:path";
import { pruneDeadStaleLocks } from "./cache.js";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  exactPathExists,
  findBlockingFileAncestor,
  findCaseInsensitiveMatch,
  findDirCaseBlocker,
  findMismatchedAncestorDir,
  isForkedFile,
  joinSourceRelPath,
  matchesPatterns,
  PROTECTED_BRANCH_NAMES,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.js";
import {
  assertValidBranchName,
  detectDefaultBranch,
  expandRepoCandidates,
  fetchRemoteBranchIfExists,
  findIgnoredRepoPaths,
  formatPrUrl,
  getCurrentBranch,
  getHeadCommit,
  getRemoteUrl,
  getRepoDirtyFiles,
  getSourceCacheLockKey,
  hasRemote,
  inspectGitTreePath,
  invalidateGraftSessionRepo,
  isAncestorCommit,
  isBareGitRepo,
  isGitRepo,
  isPartialClone,
  readGitTreeSnapshot,
  resolveCommitAuthorEnv,
  resolveRefCommit,
  resolveSourceRepo,
  runGit,
  withCacheLocks,
  withGraftSession,
  withRepoLock,
  withTempWorktree,
} from "./git.js";
import { getLastPushedBranchCommit, recordPushedBranchCommit } from "./links.js";
import { readManifest, writeManifest } from "./manifest.js";
import { hasConflictMarkers, hashCanonicalBuffer, isBinaryBuffer } from "./provenance.js";
import {
  formatForDest,
  inspectLocalCheckoutState,
  readCanonicalText,
  resolveMountNames,
  withReadableSource,
} from "./sync-helpers.js";
import type {
  GitTreeSnapshot,
  GraftMountConfig,
  PushMountOptions,
  PushMountResult,
  SyncUpstreamSource,
} from "./types.js";

interface PushFileChange {
  rel: string;
  buf: Buffer;
  hash: string;
}

type ReadableSnapshotLike = Pick<
  SyncUpstreamSource | GitTreeSnapshot,
  "exists" | "hasExactFile" | "prefetch" | "readFile" | "findCaseInsensitiveFile"
>;

interface PushPlanBase {
  name: string;
  mount: GraftMountConfig;
  srcRepoDir: string;
  isLocalCheckout: boolean;
  resolvedVia: string;
  dstRoot: string;
  lockedFiles: Record<string, string>;
  modified: PushFileChange[];
  added: PushFileChange[];
  deleted: string[];
}

type PushPlan =
  | (PushPlanBase & { noChanges: true })
  | (PushPlanBase & {
      noChanges: false;
      upstreamIsGit: boolean;
      wantRemotePush: boolean;
      effectiveCommitMsg: string | null;
      branchAlreadyCheckedOutHere: boolean;
      currentUpstreamBranch: string | null;
      trackedCleanRef: string;
      upstreamDefaultBranch: string | null;
      useWorktree: boolean;
      worktreeBaseRef: string | null;
      upstreamHeadBeforePush: string;
    });

function resolvePrUrl(
  remoteUrl: string | null | undefined,
  repoSpec: string | null | undefined,
  branch: string | null | undefined,
): string | null {
  const direct = formatPrUrl(remoteUrl, branch);
  if (direct) return direct;
  if (!repoSpec) return null;
  try {
    return formatPrUrl(expandRepoCandidates(repoSpec)[0], branch);
  } catch {
    return null;
  }
}

function findStaleUpstreamFiles(
  source: ReadableSnapshotLike,
  mount: GraftMountConfig,
  lockedFiles: Record<string, string>,
  modified: PushFileChange[],
  added: PushFileChange[],
  deleted: string[],
): string[] {
  if (!source.exists) {
    // If mount.from was deleted upstream, every locally-modified file was deleted upstream and is stale!
    return modified.map((m) => m.rel);
  }
  const stripHeader = mount.header !== false;
  const stale: string[] = [];
  const deletedSet = new Set(deleted);

  // Batch-prefetch only the exact files touched by this push (avoids reading untouched files on partial clones)
  const prefetchRels: string[] = [];
  for (const item of modified) {
    if (source.hasExactFile(item.rel)) prefetchRels.push(item.rel);
  }
  for (const item of added) {
    if (source.hasExactFile(item.rel)) prefetchRels.push(item.rel);
  }
  for (const rel of deleted) {
    if (source.hasExactFile(rel)) prefetchRels.push(rel);
  }
  source.prefetch(prefetchRels);

  for (const item of modified) {
    if (!source.hasExactFile(item.rel)) {
      stale.push(item.rel);
      continue;
    }
    const upHash = hashCanonicalBuffer(source.readFile(item.rel), item.rel, { stripHeader });
    if (upHash !== lockedFiles[item.rel] && upHash !== item.hash) {
      stale.push(item.rel);
    }
  }

  for (const item of added) {
    if (source.hasExactFile(item.rel)) {
      const upHash = hashCanonicalBuffer(source.readFile(item.rel), item.rel, { stripHeader });
      if (upHash !== item.hash) {
        stale.push(item.rel);
      }
      continue;
    }
    const caseHit = source.findCaseInsensitiveFile(item.rel);
    if (caseHit && !deletedSet.has(caseHit)) {
      stale.push(item.rel);
    }
  }

  for (const rel of deleted) {
    if (source.hasExactFile(rel)) {
      const upHash = hashCanonicalBuffer(source.readFile(rel), rel, { stripHeader });
      if (upHash !== lockedFiles[rel]) {
        stale.push(rel);
      }
    } else if (source.findCaseInsensitiveFile(rel)) {
      // Upstream case-renamed `Foo.ts -> foo.ts`: treat as stale so consumer deletion does not silently drop it!
      stale.push(rel);
    }
  }

  return stale;
}

function applyPushDelta(
  targetRepoDir: string,
  targetRoot: string,
  dstRoot: string,
  mount: GraftMountConfig,
  modified: PushFileChange[],
  added: PushFileChange[],
  deleted: string[],
  { upstreamIsGit = false, force = false }: { upstreamIsGit?: boolean; force?: boolean } = {},
): { hasCaseRenames: boolean; touchedRepoPaths: string[]; removedDirPrefixes: string[] } {
  assertNoSymlinkSegments(targetRepoDir, targetRoot, "mount.from");
  const stripHeader = mount.header !== false;

  // Detect case-only renames (`Foo.ts` -> `foo.ts`) so Git index updates cleanly on macOS APFS / Windows NTFS (`core.ignorecase=true`)
  const addedLowerMap = new Map(added.map((a) => [a.rel.toLowerCase(), a]));
  const caseRenamedOld = new Set<string>();
  const caseRenamedNew = new Set<string>();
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
  const forceCaseReplace = new Map<string, string>(); // item.rel -> existingCaseRel
  const vacatingUpstream = new Set<string>(deletedSet);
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
    const findRemainingInDir = (dirAbs: string, prefixRel: string): string | null => {
      let entries: fs.Dirent[];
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

  const isCaseCollisionSwap = (oldRel: string, newRel: string): boolean => {
    const o = oldRel.toLowerCase();
    const n = newRel.toLowerCase();
    return o === n || n.startsWith(`${o}/`) || o.startsWith(`${n}/`);
  };
  let hasCaseIndexSwap = false;
  const touchedRepoPaths = new Set<string>();
  const removedDirPrefixes: string[] = [];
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

function stageExactRepoPaths(repoDir: string, repoPaths: string[]): void {
  const unique = [...new Set(repoPaths.filter(Boolean))];
  if (unique.length === 0) return;
  const CHUNK = 100;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const tracked = new Set(
      (
        runGit(["--literal-pathspecs", "-c", "core.quotepath=false", "ls-files", "--", ...chunk], repoDir, {
          allowFailure: true,
        }) ?? ""
      )
        .split(/\r?\n/)
        .filter(Boolean),
    );
    const valid = chunk.filter((p) => tracked.has(p) || exactPathExists(repoDir, p));
    if (valid.length > 0) {
      runGit(["--literal-pathspecs", "add", "-A", "--", ...valid], repoDir);
    }
  }
}

function isTouchedRepoPath(p: string, touchedSet: Set<string>, removedDirPrefixes: string[]): boolean {
  if (touchedSet.has(p)) return true;
  return removedDirPrefixes.some((d) => p === d || p.startsWith(`${d}/`));
}

/**
 * Pushes local edits made inside a grafted folder cleanly back to the upstream source repo.
 * Uses two-phase pre-validation so multi-mount pushes never partially mutate one mount if another fails.
 */
export function pushMount(cwd: string, mountName?: string | null, opts?: PushMountOptions): PushMountResult[];
export function pushMount(cwd: string, opts: PushMountOptions): PushMountResult[];
export function pushMount(
  cwd: string,
  mountNameOrOpts: string | PushMountOptions | null = null,
  maybeOpts: PushMountOptions = {},
): PushMountResult[] {
  const isOptsSecond = mountNameOrOpts !== null && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts = isOptsSecond ? mountNameOrOpts : maybeOpts;
  const {
    mountNames = null,
    branch = null,
    commitMessage = null,
    commitMessages = null,
    dryRun = false,
    remote = false,
    forcePush = false,
    force = false,
    localOverride = null,
  } = opts;

  if (branch) {
    assertValidBranchName(branch);
  }

  return withGraftSession(() => {
    if (!dryRun) pruneDeadStaleLocks();
    return withRepoLock(cwd, () => {
    const manifest = readManifest(cwd);
    const names =
      Array.isArray(mountNames) && mountNames.length > 0
        ? mountNames.map((n) => {
            if (!Object.hasOwn(manifest.mounts, n)) {
              throw new Error(`Mount "${n}" not found in graft.json.`);
            }
            return n;
          })
        : resolveMountNames(manifest, mountName);
    const cacheLockKeys = names.map((n) => getSourceCacheLockKey(cwd, manifest.mounts[n], { mountName: n, localOverride }));

    return withCacheLocks(cacheLockKeys, () => {
      // Phase 1: Validate ALL mounts & compute plans before mutating any upstream file, branch, or remote!
      const plans: PushPlan[] = [];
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

        const modified: PushFileChange[] = [];
        const added: PushFileChange[] = [];
        const deleted: string[] = [];
        const conflicted: string[] = [];

        for (const rel of localRelFiles) {
          if (isForkedFile(rel, mount)) continue;
          const dstPath = path.join(dstRoot, rel);
          const localBuf = fs.readFileSync(dstPath);
          if (hasConflictMarkers(localBuf, rel)) {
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
          (commitMessages && Object.hasOwn(commitMessages, name) ? commitMessages[name] : null) ||
          commitMessage ||
          (wantRemotePush ? `graft(${name}): upstream local fixes` : null);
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
        // (`resolveSourceRepo` already fetched `origin/<ref>` non-destructively for linked local checkouts.)
        const trackedCleanRef =
          upstreamIsGit && isLocalCheckout
            ? inspectLocalCheckoutState(srcRepoDir, mount).cleanRef || "HEAD"
            : "HEAD";
        let worktreeBaseRef: string | null = null;
        let existingPrBranchRef: string | null = null;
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
        if (force && upstreamIsGit && useWorktree) {
          // Preserve strict two-phase atomicity on `--force` bare/worktree pushes by checking tree symlinks in Phase 1
          const checkCommit = resolveRefCommit(srcRepoDir, worktreeBaseRef || trackedCleanRef || "HEAD");
          if (checkCommit) {
            inspectGitTreePath(srcRepoDir, checkCommit, mount.from, "mount.from");
          }
        }
        if (!force) {
          withReadableSource(srcRepoDir, mount, { isLocalCheckout, fromLocal: false, preload: "none" }, (cleanSource) => {
            if (useWorktree) {
              upstreamHeadBeforePush = cleanSource.commit || upstreamHeadBeforePush;
            }
            const stale = findStaleUpstreamFiles(cleanSource, mount, lockedFiles, modified, added, deleted);
            if (stale.length > 0) {
              throw new Error(
                `Refusing to push mount "${name}": upstream has newer changes in ${stale.join(", ")} since your last pull. Run \`graft pull ${name}\` to sync/merge first, or pass --force to push your local state upstream (required after modify/delete conflicts).`,
              );
            }
          });

          // Also protect external/teammate commits on an existing target/PR branch (both worktree and direct checkout)!
          if (existingPrBranchRef && branch) {
            const prTip = resolveRefCommit(srcRepoDir, existingPrBranchRef);
            const lastOurs = getLastPushedBranchCommit(cwd, name, branch);
            // If `lastOurs` is an ancestor of `prTip` and NO commit between them touched `mount.from`
            // (e.g. another mount stacked its commit on the same PR branch), skip false external-commit refusal!
            const untouchedSinceOurs =
              Boolean(prTip && lastOurs) &&
              (prTip === lastOurs ||
                (isAncestorCommit(srcRepoDir, lastOurs, prTip) &&
                  (
                    runGit(["--literal-pathspecs", "diff", "--name-only", lastOurs!, prTip!, "--", mount.from], srcRepoDir, {
                      allowFailure: true,
                    }) ?? ""
                  ).trim() === ""));
            if (prTip && !untouchedSinceOurs) {
              const prSource = readGitTreeSnapshot(srcRepoDir, existingPrBranchRef, mount.from, {
                include: mount.include,
                exclude: mount.exclude,
                preload: "none",
              });
              const prStale = findStaleUpstreamFiles(prSource, mount, lockedFiles, modified, added, deleted);
              if (prStale.length > 0) {
                throw new Error(
                  `Refusing to push mount "${name}": branch "${branch}" has external commits modifying ${prStale.join(", ")}. Pull/merge those changes or pass --force to overwrite.`,
                );
              }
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
          upstreamDefaultBranch,
          useWorktree,
          worktreeBaseRef,
          upstreamHeadBeforePush,
        });
      }

      // Phase 2: Execute validated plans (stacking commits cleanly when multiple mounts share one upstream repo + branch!)
      const advancedBranchBase = new Map<string, string>();
      const lastWorktreePushIdxByBranchKey = new Map<string, number>();
      if (!dryRun && branch) {
        for (let i = 0; i < plans.length; i++) {
          const p = plans[i];
          if (!p.noChanges && p.useWorktree && p.wantRemotePush) {
            lastWorktreePushIdxByBranchKey.set(`${path.resolve(p.srcRepoDir)}:${branch}`, i);
          }
        }
      }
      const resultsByBranchKey = new Map<string, PushMountResult[]>();
      const results: PushMountResult[] = [];
      for (let planIdx = 0; planIdx < plans.length; planIdx++) {
        const plan = plans[planIdx];
        const {
          name,
          mount,
          srcRepoDir,
          resolvedVia,
          dstRoot,
          lockedFiles,
          modified,
          added,
          deleted,
        } = plan;

        if (plan.noChanges) {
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
          upstreamDefaultBranch,
          useWorktree,
          worktreeBaseRef,
          upstreamHeadBeforePush,
        } = plan;
        const stripHeader = mount.header !== false;

        let nextCommit = getHeadCommit(srcRepoDir) || "local";
        let didCommit = false;
        let remotePushed = false;
        let remoteUpToDate = false;
        let prUrl: string | null = null;
        const ref = mount.ref || "main";
        const refBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
        const isProtectedBranch =
          !branch ||
          branch === refBranch ||
          PROTECTED_BRANCH_NAMES.has(branch) ||
          Boolean(upstreamDefaultBranch && branch === upstreamDefaultBranch);
        const allowForcePushBranch = Boolean(forcePush && branch && !isProtectedBranch);
        const branchKey = branch ? `${path.resolve(srcRepoDir)}:${branch}` : null;

        if (useWorktree) {
          const baseRef = (branchKey && advancedBranchBase.get(branchKey)) || worktreeBaseRef || "HEAD";
          withTempWorktree(srcRepoDir, { ref: baseRef, branch, sparsePath: mount.from }, (wtDir) => {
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
            if (stagedList.length > 0 && effectiveCommitMsg) {
              const authorEnv = resolveCommitAuthorEnv(wtDir, cwd);
              if (isPartialClone(wtDir)) {
                // On `--filter=blob:none` partial clones, regular `git commit` triggers promisor fetches
                // for every untouched blob in the repo; `write-tree --missing-ok` + `commit-tree` commits
                // ONLY the touched blobs without ever downloading unrelated repository assets!
                const treeOid = runGit(["write-tree", "--missing-ok"], wtDir);
                const parentSha = getHeadCommit(wtDir);
                const gpgSign = runGit(["config", "--bool", "commit.gpgsign"], wtDir, { allowFailure: true }) === "true";
                const commitArgs = [
                  "commit-tree",
                  treeOid,
                  ...(parentSha ? ["-p", parentSha] : []),
                  ...(gpgSign ? ["-S"] : []),
                  "-m",
                  effectiveCommitMsg,
                ];
                const newSha = runGit(commitArgs, wtDir, { env: authorEnv });
                const reflogSubject = String(effectiveCommitMsg).split(/\r?\n/)[0].slice(0, 72);
                runGit(["update-ref", "-m", `commit: ${reflogSubject}`, "HEAD", newSha], wtDir);
              } else {
                runGit(["commit", "-m", effectiveCommitMsg], wtDir, { env: authorEnv });
              }
              didCommit = true;
            }
            nextCommit = getHeadCommit(wtDir) || nextCommit;
            if (branchKey && nextCommit && nextCommit !== "local") {
              advancedBranchBase.set(branchKey, nextCommit);
            }
            const isFinalPushForBranch =
              !branchKey || lastWorktreePushIdxByBranchKey.get(branchKey) === planIdx;
            if (wantRemotePush && isFinalPushForBranch) {
              if (!hasRemote(wtDir, "origin")) {
                throw new Error(`Upstream repo at ${srcRepoDir} has no "origin" remote to push branch "${branch}".`);
              }
              let skipIdenticalRemote = false;
              if (allowForcePushBranch) {
                const filterArgs = isPartialClone(wtDir) ? ["--filter=blob:none"] : [];
                const fetchedRemote = runGit(["fetch", ...filterArgs, "origin", `refs/heads/${branch}`], wtDir, {
                  allowFailure: true,
                  env: { GIT_TERMINAL_PROMPT: "0" },
                });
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
                const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
                const pushArgs = allowForcePushBranch ? ["push", "--force", "-u", "origin", refspec] : ["push", "-u", "origin", refspec];
                runGit(pushArgs, wtDir);
                remotePushed = true;
              }
              prUrl = resolvePrUrl(getRemoteUrl(wtDir, "origin"), mount.repo, branch);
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
            runGit(["push", "-u", "origin", `refs/heads/${targetBranch}:refs/heads/${targetBranch}`], srcRepoDir);
            remotePushed = true;
            prUrl = resolvePrUrl(getRemoteUrl(srcRepoDir, "origin"), mount.repo, targetBranch);
          }
        }

        const pushedToTrackedRef = (!branch && currentUpstreamBranch === refBranch) || branch === refBranch;
        const shouldUpdateLock = !upstreamIsGit || (pushedToTrackedRef && Boolean(effectiveCommitMsg) && didCommit);

        if (branch && effectiveCommitMsg && didCommit && upstreamIsGit && nextCommit && nextCommit !== "local") {
          recordPushedBranchCommit(cwd, name, branch, nextCommit);
        }

        if (shouldUpdateLock) {
          const nextLocked: Record<string, string> = Object.assign(Object.create(null), lockedFiles);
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
              const fc: Record<string, string> = Object.assign(Object.create(null), mount.fileCommits);
              for (const item of [...modified, ...added]) delete fc[item.rel];
              for (const rel of deleted) delete fc[rel];
              for (const [k, v] of Object.entries(fc)) {
                if (!Object.hasOwn(nextLocked, k) || v === nextCommit) delete fc[k];
              }
              if (Object.keys(fc).length > 0) mount.fileCommits = fc;
              else delete mount.fileCommits;
            }
          } else {
            const fc: Record<string, string> = Object.assign(Object.create(null), mount.fileCommits ?? {});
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

        if (didCommit || remotePushed) {
          invalidateGraftSessionRepo(srcRepoDir);
        }

        const pushResult: PushMountResult = {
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
        };
        results.push(pushResult);
        if (useWorktree && wantRemotePush && branchKey) {
          const groupResults = resultsByBranchKey.get(branchKey) ?? [];
          groupResults.push(pushResult);
          resultsByBranchKey.set(branchKey, groupResults);
          if (lastWorktreePushIdxByBranchKey.get(branchKey) === planIdx) {
            for (const prev of groupResults) {
              prev.remotePushed = remotePushed;
              prev.remoteUpToDate = remoteUpToDate;
              prev.prUrl = prUrl;
            }
          }
        }
      }

      return results;
    });
  });
  });
}
