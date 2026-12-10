/// <reference types="node" />

export interface GraftMountConfig {
  repo: string;
  local?: string;
  from: string;
  to: string;
  ref: string;
  include?: string[];
  exclude?: string[];
  forked?: string[];
  mode?: "both" | "pull";
  header: boolean;
  commit?: string;
  fileCommits?: Record<string, string>;
  files: Record<string, string>;
}

export interface GraftManifest {
  version: number;
  mounts: Record<string, GraftMountConfig>;
}

export interface AddMountOptions {
  name: string;
  repo?: string;
  local?: string;
  from: string;
  to: string;
  ref?: string;
  include?: string[];
  exclude?: string[];
  forked?: string[];
  mode?: "both" | "pull";
  header?: boolean;
  saveLocal?: boolean;
  fromLocal?: boolean;
  force?: boolean;
}

export interface PullMountOptions {
  mountName?: string | null;
  fetchRemote?: boolean;
  force?: boolean;
  fromLocal?: boolean;
  localOverride?: string | null;
}

export interface PullMountResult {
  name: string;
  commit: string;
  resolvedVia: string;
  sourceNote: string | null;
  updated: string[];
  merged: string[];
  conflicts: string[];
  keptLocal: string[];
  removed: string[];
}

export interface PushMountOptions {
  mountName?: string | null;
  branch?: string | null;
  commitMessage?: string | null;
  dryRun?: boolean;
  remote?: boolean;
  forcePush?: boolean;
  force?: boolean;
  localOverride?: string | null;
}

export interface PushMountResult {
  name: string;
  dryRun?: boolean;
  pushed: string[];
  added: string[];
  deleted: string[];
  branch: string | null;
  commit: string | null;
  committed?: boolean;
  remotePushed: boolean;
  remoteUpToDate?: boolean;
  prUrl: string | null;
  isolatedWorktree?: boolean;
  pushedToTrackedRef?: boolean;
  resolvedVia: string;
}

export type ReconcileMode = "both" | "pull" | "push";

export interface ReconcileOptions {
  mountName?: string | null;
  mode?: ReconcileMode;
  branchPrefix?: string;
  commitMessage?: string | null;
  remote?: boolean;
  forcePush?: boolean;
  allowDeletes?: boolean;
  dryRun?: boolean;
  fetchRemote?: boolean;
  force?: boolean;
  verify?: string | null;
  localOverride?: string | null;
}

export interface ReconcileMountResult {
  name: string;
  repo: string;
  from: string;
  to: string;
  ref: string;
  initialState: CheckMountReport["state"];
  finalState: CheckMountReport["state"];
  action:
    | "noop"
    | "pulled"
    | "pushed"
    | "merged-and-pushed"
    | "would-pull"
    | "would-push"
    | "would-merge-and-push"
    | "skipped"
    | "conflict"
    | "error";
  reason: string | null;
  pull: PullMountResult | null;
  push: PushMountResult | null;
  conflicts: string[];
  error: string | null;
}

export interface ReconcileVerificationResult {
  ran: boolean;
  ok: boolean;
  command: string;
  exitCode: number | null;
  output: string;
}

export interface ReconcileReport {
  ok: boolean;
  exitCode: 0 | 1 | 2 | 3;
  mode: ReconcileMode;
  dryRun: boolean;
  changedLocal: boolean;
  pushedUpstream: boolean;
  hasConflicts: boolean;
  hasErrors: boolean;
  mounts: ReconcileMountResult[];
  verification: ReconcileVerificationResult | null;
}

export interface CheckMountReport {
  name: string;
  state: "in-sync" | "behind" | "local-edits" | "diverged" | "conflicted" | "broken" | "source-error";
  repo: string;
  from: string;
  to: string;
  ref: string;
  lockedCommit: string | null;
  upstreamCommit: string | null;
  sourceAvailable: boolean;
  resolvedVia: string | null;
  sourceNote: string | null;
  sourceError: string | null;
  localConflicted: string[];
  localModified: string[];
  localAdded: string[];
  localMissing: string[];
  localForked: string[];
  upstreamChanged: string[];
  upstreamAdded: string[];
  upstreamDeleted: string[];
}

export interface CacheRepoInfo {
  key: string;
  path: string;
  url: string | null;
  bare: boolean;
  partial: boolean;
  bytes: number;
  mtimeMs: number;
}

export interface CacheLockInfo {
  name: string;
  path: string;
  pid: number | null;
  alive: boolean;
  ageMs: number;
  stale: boolean;
}

export interface CacheInspectResult {
  root: string;
  reposDir: string;
  locksDir: string;
  totalBytes: number;
  legacyCount: number;
  repos: CacheRepoInfo[];
  staleLocks: CacheLockInfo[];
  activeLocks: CacheLockInfo[];
}

export interface CacheCleanResult {
  root: string;
  removedRepos: Array<{ key: string; url: string | null; bytes: number }>;
  freedBytes: number;
  removedLocks: string[];
  skippedActiveLocks: number;
}

export interface GitTreeSnapshot {
  commit: string | null;
  exists: boolean;
  isGitTree: true;
  files: string[];
  prefetch(rels: string[]): void;
  readFile(rel: string): Buffer;
  getMode(rel: string): number;
  hasExactFile(rel: string): boolean;
  findCaseInsensitiveFile(rel: string): string | null;
}

export interface DoctorReport {
  ok: boolean;
  environment: {
    node: string;
    platform: string;
    arch: string;
    git: string | null;
    hostname: string;
  };
  links: {
    machine: Array<{ repo: string; path: string; exists: boolean }>;
    projectLocal: Array<{ mount: string; path: string; raw: string; exists: boolean }>;
    configPath: string;
  };
  cache: {
    root: string;
    repoCount: number;
    totalBytes: number;
    legacyCount: number;
    staleLockCount: number;
  };
  mounts: Array<CheckMountReport & { localCheckoutWarning: string | null }>;
  warnings: string[];
  errors: string[];
}

export interface WatchEvent {
  type: "watching" | "synced" | "removed" | "skipped-dirty" | "manifest-deferred" | "source-missing" | "source-restored" | "error";
  mount: string;
  file?: string;
  srcRoot?: string;
  dstRoot?: string;
  mode?: "fs" | "poll";
  resolvedVia?: string;
  error?: unknown;
}

export interface WatchOptions {
  mountName?: string | null;
  force?: boolean;
  updateManifest?: boolean;
  pollIntervalMs?: number;
  localOverride?: string | null;
  onEvent?: (event: WatchEvent) => void;
}

export const MANIFEST_FILENAME: "graft.json";
export const LOCAL_LINKS_FILENAME: ".graft.local.json";

export function addMount(cwd: string, opts: AddMountOptions): PullMountResult[];
export function removeMount(
  cwd: string,
  mountName: string,
  opts?: { deleteFiles?: boolean },
): { name: string; to: string; deletedFiles: number };
export function pullMount(cwd: string, mountName?: string | null, opts?: PullMountOptions): PullMountResult[];
export function pullMount(cwd: string, opts: PullMountOptions): PullMountResult[];
export function pushMount(cwd: string, mountName?: string | null, opts?: PushMountOptions): PushMountResult[];
export function pushMount(cwd: string, opts: PushMountOptions): PushMountResult[];
export function reconcileMounts(cwd: string, mountName?: string | null, opts?: ReconcileOptions): ReconcileReport;
export function reconcileMounts(cwd: string, opts: ReconcileOptions): ReconcileReport;
export function checkMounts(
  cwd: string,
  opts?: { mountName?: string | null; fetchRemote?: boolean; fromLocal?: boolean; localOverride?: string | null },
): CheckMountReport[];
export function doctorMounts(cwd: string, opts?: { fetchRemote?: boolean }): DoctorReport;
export function watchMounts(cwd: string, opts?: WatchOptions): { close(): void };

export function linkRepo(
  repoOrMount: string,
  localPath: string,
  opts?: { cwd?: string; projectLocal?: boolean },
): { scope: "machine" | "project-local"; key: string; path: string; warning?: string | null };
export function unlinkRepo(
  repoOrMount: string,
  opts?: { cwd?: string; projectLocal?: boolean },
): { scope: "machine" | "project-local"; key: string; removed: boolean };
export function listLinks(opts?: { cwd?: string }): DoctorReport["links"];
export function normalizeRepoKey(repoSpec: string): string;
export function resolveLocalLink(
  cwd: string,
  mountName: string,
  mount: Partial<GraftMountConfig>,
  opts?: { localOverride?: string | null },
): { dir: string; via: string } | null;

export function readManifest(cwd: string): GraftManifest;
export function writeManifest(cwd: string, manifest: GraftManifest): void;
export function findProjectRoot(
  startDir: string,
  opts?: { preferGitRoot?: boolean },
): { root: string; hasManifest: boolean };

export function stampProvenanceHeader(
  text: string,
  relPath: string,
  meta: { repo: string; sourceRelPath: string; commit: string },
): string;
export function stripProvenanceHeader(text: string, relPath: string): string;
export function hasExpectedProvenanceHeader(
  text: string,
  relPath: string,
  meta: { repo: string; sourceRelPath: string },
): boolean;
export function inspectCache(opts?: { fast?: boolean }): CacheInspectResult;
export function cleanCache(opts?: { target?: string | null; pruneLocks?: boolean }): CacheCleanResult;
export function formatBytes(bytes: number): string;
export function hashCanonicalBuffer(buf: Buffer, relPath: string, opts?: { stripHeader?: boolean }): string;
export function hasConflictMarkers(buf: Buffer, relPath?: string): boolean;
export function commentStyleForFile(relPath: string): "line" | "dash" | "block" | "hash" | "html" | "jsx" | null;
export function walkFilteredFiles(rootDir: string, opts?: { include?: string[]; exclude?: string[] }): string[];
export function matchesPatterns(relPath: string, include?: string[], exclude?: string[]): boolean;
export function globToRegExp(pattern: string): RegExp;
export function threeWayMerge(
  baseText: string,
  oursText: string,
  theirsText: string,
  labels?: { ours?: string; base?: string; theirs?: string },
): { content: string; conflict: boolean };
export function resolveSourceRepo(
  cwd: string,
  mount: Partial<GraftMountConfig>,
  opts?: {
    mountName?: string;
    fetchRemote?: boolean;
    allowClone?: boolean;
    fromLocal?: boolean;
    localOverride?: string | null;
  },
): { dir: string; isLocalCheckout: boolean; resolvedVia: string };
export function expandRepoCandidates(repoSpec: string): string[];
export function formatPrUrl(remoteUrl: string, branch: string): string | null;
export function detectDefaultBranch(opts?: { localDir?: string | null; repoSpec?: string | null }): string;
export function withCacheLock<T>(lockName: string, fn: () => T, opts?: { timeoutMs?: number; staleMs?: number }): T;
export function withTempWorktree<T>(
  repoDir: string,
  opts: { ref?: string; branch?: string | null; sparsePath?: string | null },
  fn: (worktreeDir: string) => T,
): T;
export function readGitTreeSnapshot(
  repoDir: string,
  ref: string,
  mountFrom: string,
  opts?: { include?: string[]; exclude?: string[]; preload?: "filtered" | "none" },
): GitTreeSnapshot;
export function isPartialClone(repoDir: string): boolean;
