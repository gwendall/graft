export { addMount, removeMount, pullMount, pushMount, checkMounts, doctorMounts } from "./engine.js";
export { reconcileMounts } from "./reconcile.js";
export { watchMounts } from "./watch.js";
export {
  linkRepo,
  unlinkRepo,
  listLinks,
  normalizeRepoKey,
  resolveLocalLink,
  LOCAL_LINKS_FILENAME,
} from "./links.js";
export { readManifest, writeManifest, findProjectRoot, MANIFEST_FILENAME } from "./manifest.js";
export {
  stampProvenanceHeader,
  stripProvenanceHeader,
  hasExpectedProvenanceHeader,
  hashCanonicalBuffer,
  hasConflictMarkers,
  commentStyleForFile,
} from "./provenance.js";
export { inspectCache, cleanCache, formatBytes } from "./cache.js";
export { walkFilteredFiles, matchesPatterns, globToRegExp } from "./files.js";
export {
  threeWayMerge,
  resolveSourceRepo,
  expandRepoCandidates,
  formatPrUrl,
  detectDefaultBranch,
  withCacheLock,
  withTempWorktree,
  readGitTreeSnapshot,
  isPartialClone,
} from "./git.js";
export type {
  GraftMountConfig,
  GraftManifest,
  AddMountOptions,
  PullMountOptions,
  PullMountResult,
  PushMountOptions,
  PushMountResult,
  ReconcileMode,
  ReconcileOptions,
  ReconcileMountResult,
  ReconcileVerificationResult,
  ReconcileReport,
  CheckMountState,
  CheckMountReport,
  CacheRepoInfo,
  CacheLockInfo,
  CacheInspectResult,
  CacheCleanResult,
  GitTreeSnapshot,
  DoctorReport,
  WatchEvent,
  WatchOptions,
  CommentStyle,
  ResolvedSourceRepo,
  ParsedGitRemoteUrl,
} from "./types.js";
