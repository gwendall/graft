import fs from "node:fs";
import path from "node:path";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  exactPathExists,
  findCaseInsensitiveMatch,
  FORBIDDEN_OBJECT_KEYS,
  joinSourceRelPath,
  pathsOverlap,
  walkFilteredFiles,
} from "./files.js";
import {
  findIgnoredRepoPaths,
  getCurrentBranch,
  getHeadCommit,
  getRepoDirtyFiles,
  isAncestorCommit,
  isBareGitRepo,
  isGitRepo,
  readGitTreeSnapshot,
  resolveRefCommit,
} from "./git.js";
import { isBinaryBuffer, stampProvenanceHeader, stripProvenanceHeader } from "./provenance.js";
import type { GraftManifest, GraftMountConfig, SyncUpstreamSource } from "./types.js";

export function assertValidMountName(name: string): void {
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) ||
    FORBIDDEN_OBJECT_KEYS.has(name) ||
    name.includes("..") ||
    name.endsWith(".") ||
    name.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid mount name "${String(name)}": use 1-64 characters (letters, digits, ".", "_", "-") starting with a letter or digit, without "..", trailing ".", or ".lock".`,
    );
  }
}

export function readCanonicalText(
  buf: Buffer,
  relPath: string,
  { stripHeader = true }: { stripHeader?: boolean } = {},
): string {
  const raw = buf.toString("utf8");
  return stripHeader ? stripProvenanceHeader(raw, relPath) : raw;
}

export function formatForDest(buf: Buffer, relPath: string, mount: GraftMountConfig, commit: string): Buffer {
  if (mount.header === false || isBinaryBuffer(buf)) return buf;
  const sourceRelPath = joinSourceRelPath(mount.from, relPath);
  const stamped = stampProvenanceHeader(buf.toString("utf8"), relPath, {
    repo: mount.repo,
    sourceRelPath,
    commit,
  });
  return Buffer.from(stamped, "utf8");
}

export function resolveMountNames(manifest: GraftManifest, name?: string | null): string[] {
  const names = Object.keys(manifest.mounts);
  if (name) {
    if (!Object.hasOwn(manifest.mounts, name)) {
      throw new Error(`Mount "${name}" not found in graft.json. Available: ${names.join(", ") || "(none)"}`);
    }
    return [name];
  }
  return names;
}

export function assertNoMountOverlap(manifest: GraftManifest, name: string, cleanTo: string): void {
  for (const [otherName, otherMount] of Object.entries(manifest.mounts)) {
    if (otherName === name) continue;
    if (pathsOverlap(cleanTo, otherMount.to)) {
      throw new Error(
        `Destination "${cleanTo}" overlaps existing mount "${otherName}" ("${otherMount.to}"). Choose a non-overlapping --to directory.`,
      );
    }
  }
}

export function assertNoManifestOverlaps(manifest: GraftManifest): void {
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

export interface LocalCheckoutState {
  isBare: boolean;
  headCommit: string | null;
  currentBranch: string | null;
  refBranch: string;
  originAheadOfLocal: boolean;
  originDivergedFromLocal: boolean;
  readonly dirtyInFrom: string[];
  onExpectedRef: boolean;
  cleanRef: string | null;
}

export function inspectLocalCheckoutState(srcRepoDir: string, mount: GraftMountConfig): LocalCheckoutState {
  const ref = mount.ref || "main";
  const refBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
  const isBare = isBareGitRepo(srcRepoDir);
  const headCommit = getHeadCommit(srcRepoDir);
  const currentBranch = getCurrentBranch(srcRepoDir);
  const subPath = mount.from === "." ? undefined : mount.from;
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
  const originDivergedFromLocal = Boolean(
    localBranchCommit &&
      originBranchCommit &&
      localBranchCommit !== originBranchCommit &&
      !originAheadOfLocal &&
      !isAncestorCommit(srcRepoDir, originBranchCommit, localBranchCommit),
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
  // Compute `git status` lazily so reading from `cleanRef` on a different branch never pays a full working-tree index scan!
  let cachedDirty: string[] | null = null;
  return {
    isBare,
    headCommit,
    currentBranch,
    refBranch,
    originAheadOfLocal,
    originDivergedFromLocal,
    get dirtyInFrom() {
      if (cachedDirty === null) {
        cachedDirty = isBare ? [] : getRepoDirtyFiles(srcRepoDir, subPath);
      }
      return cachedDirty;
    },
    onExpectedRef: Boolean(onExpectedRef),
    cleanRef,
  };
}

function createFsSource(repoDir: string, mount: GraftMountConfig): SyncUpstreamSource {
  const srcRoot = assertSafeSubpath(repoDir, mount.from, "mount.from", { allowRoot: true });
  assertNoSymlinkSegments(repoDir, srcRoot, "mount.from");
  const exists = fs.existsSync(srcRoot) && fs.lstatSync(srcRoot).isDirectory();
  const repoIsGit = isGitRepo(repoDir);
  const commit = (repoIsGit ? getHeadCommit(repoDir) : null) || "local";
  let files = exists ? walkFilteredFiles(srcRoot, mount) : [];
  // Even on `--from-local`, never copy `.gitignore`'d build artifacts (Swift `.build/`, Rust `target/`, `__pycache__/`, etc.)!
  if (repoIsGit && files.length > 0) {
    const repoPaths = files.map((rel) => joinSourceRelPath(mount.from, rel));
    const ignoredSet = new Set(findIgnoredRepoPaths(repoDir, repoPaths));
    if (ignoredSet.size > 0) {
      files = files.filter((rel) => !ignoredSet.has(joinSourceRelPath(mount.from, rel)));
    }
  }
  const isSafeRegularFile = (fp: string): boolean => {
    try {
      assertNoSymlinkSegments(repoDir, fp, "source file");
      return fs.lstatSync(fp).isFile();
    } catch {
      return false;
    }
  };
  return {
    commit,
    exists,
    isGitTree: false,
    srcLabel: srcRoot,
    files,
    prefetch() {},
    readFile(rel) {
      const fp = assertSafeSubpath(srcRoot, rel, "source file");
      assertNoSymlinkSegments(repoDir, fp, "source file");
      return fs.readFileSync(fp);
    },
    getMode(rel) {
      const fp = assertSafeSubpath(srcRoot, rel, "source file");
      assertNoSymlinkSegments(repoDir, fp, "source file");
      return fs.statSync(fp).mode;
    },
    hasExactFile(rel) {
      if (!exists) return false;
      if (!exactPathExists(srcRoot, rel)) return false;
      const fp = assertSafeSubpath(srcRoot, rel, "source file");
      return isSafeRegularFile(fp);
    },
    findCaseInsensitiveFile(rel) {
      if (!exists) return null;
      const hit = findCaseInsensitiveMatch(srcRoot, rel);
      if (!hit) return null;
      const fp = assertSafeSubpath(srcRoot, hit, "source file");
      return isSafeRegularFile(fp) ? hit : null;
    },
  };
}

/**
 * Provides a uniform read-only source snapshot for `mount.from`:
 * - Uses direct filesystem reads only for non-Git dirs or clean local checkouts already on the tracked ref (or `--from-local`).
 * - Uses zero-worktree direct Git tree reads (`git ls-tree` + `git cat-file --batch`) for remote caches, bare repos,
 *   and local checkouts on another branch or with dirty files (hundreds of times faster on large monorepos!).
 */
export function withReadableSource<T>(
  srcRepoDir: string,
  mount: GraftMountConfig,
  {
    isLocalCheckout,
    fromLocal = false,
    preload = "filtered",
  }: { isLocalCheckout: boolean; fromLocal?: boolean; preload?: "filtered" | "none" },
  fn: (source: SyncUpstreamSource, sourceNote: string | null) => T,
): T {
  // Always validate mount.from against traversal / `.git` / NUL bytes upfront
  assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });

  if (!isGitRepo(srcRepoDir)) {
    return fn(createFsSource(srcRepoDir, mount), null);
  }

  if (!isLocalCheckout) {
    const snap = readGitTreeSnapshot(srcRepoDir, "HEAD", mount.from, {
      include: mount.include,
      exclude: mount.exclude,
      preload,
    });
    return fn({ ...snap, srcLabel: `${srcRepoDir}:${mount.from}` }, null);
  }

  const state = inspectLocalCheckoutState(srcRepoDir, mount);
  if (fromLocal) {
    if (state.isBare) {
      throw new Error(
        `Cannot use --from-local on bare Git repository at ${srcRepoDir}: bare repositories have no working tree.`,
      );
    }
    return fn(createFsSource(srcRepoDir, mount), null);
  }
  if (!state.isBare && state.onExpectedRef && state.headCommit && state.dirtyInFrom.length === 0) {
    // Validate on-disk mount.from symlinks first, then read from Git `HEAD` tree rather than walking disk
    // so `.gitignore`'d build artifacts inside `mount.from` (Swift `.build/`, Rust `target/`, `.venv/`, etc.)
    // are NEVER leaked into consumer repos!
    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
    assertNoSymlinkSegments(srcRepoDir, srcRoot, "mount.from");
    const snap = readGitTreeSnapshot(srcRepoDir, "HEAD", mount.from, {
      include: mount.include,
      exclude: mount.exclude,
      preload,
    });
    const divergedNote = state.originDivergedFromLocal
      ? `local "${state.refBranch}" and "origin/${state.refBranch}" have diverged; read from local "${state.refBranch}" (reconcile your upstream checkout)`
      : null;
    return fn({ ...snap, srcLabel: `${srcRepoDir}:${mount.from}` }, divergedNote);
  }

  if (state.cleanRef) {
    const reason = state.isBare
      ? `local upstream at ${srcRepoDir} is a bare Git repository`
      : state.originAheadOfLocal && state.currentBranch === state.refBranch
        ? `local "${state.refBranch}" is behind "origin/${state.refBranch}"`
        : !state.onExpectedRef
          ? `local checkout is on "${state.currentBranch || "detached HEAD"}"`
          : `local checkout has uncommitted changes in "${mount.from}"`;
    const divergedSuffix = state.originDivergedFromLocal
      ? `; note: local "${state.refBranch}" and "origin/${state.refBranch}" have diverged`
      : "";
    const note = `${reason}; read cleanly from Git ref "${state.cleanRef}"${divergedSuffix}${state.isBare ? "" : " (pass --from-local to pull local WIP)"}`;
    const snap = readGitTreeSnapshot(srcRepoDir, state.cleanRef, mount.from, {
      include: mount.include,
      exclude: mount.exclude,
      preload,
    });
    return fn({ ...snap, srcLabel: `${srcRepoDir}@${state.cleanRef}:${mount.from}` }, note);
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
