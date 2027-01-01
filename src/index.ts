export { addMount, removeMount, pullMount, pushMount, checkMounts, doctorMounts } from "./engine.js";
export { scanFleetDoctor } from "./check.js";
export { auditWorkflows, auditGitHubRepo, fixDoctorIssues, initCiWorkflow, getPackageVersion } from "./workflows.js";
export { reconcileMounts } from "./reconcile.js";
export { watchMounts } from "./watch.js";
export {
  SOURCE_MANIFEST_FILENAME,
  parseSourceManifest,
  readSourceManifestFromSource,
  checkPeerDependencies,
  satisfiesVersionRange,
} from "./source-manifest.js";
export {
  getUpstreamChangelog,
  extractExportedSymbols,
  diffExportedSymbols,
  formatReconcilePrMarkdown,
} from "./changelog.js";
export {
  computeCiConfigHash,
  computeMountsTreeHash,
  buildCiSyncTargets,
  formatSyncStateComment,
  stripSyncStateComment,
  appendSyncStateComment,
  parseSyncStateComment,
  hasManualBranchEdits,
  manifestsMatchOpenCleanPr,
  evaluateOpenPrSkip,
} from "./ci-state.js";
export type {
  CiSyncTargetState,
  CiSyncStateV1,
  OpenPrCheckMount,
  EvaluateOpenPrInput,
  EvaluateOpenPrDecision,
} from "./ci-state.js";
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
export { inspectCache, cleanCache, pruneDeadStaleLocks, formatBytes } from "./cache.js";
export { walkFilteredFiles, matchesPatterns, globToRegExp } from "./files.js";
export {
  threeWayMerge,
  resolveSourceRepo,
  expandRepoCandidates,
  formatPrUrl,
  detectDefaultBranch,
  withCacheLock,
  withGraftSession,
  withTempWorktree,
  readGitTreeSnapshot,
  isPartialClone,
} from "./git.js";
export type {
  GraftMountConfig,
  GraftManifest,
  GraftSourceManifest,
  PeerDependencyStatus,
  PeerDependencyCheckResult,
  UpstreamCommitSummary,
  ExportDiffSummary,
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
  DoctorOptions,
  DoctorReport,
  DoctorFixOptions,
  DoctorFixAction,
  DoctorFixReport,
  WorkflowFindingCode,
  WorkflowFinding,
  WorkflowActionRef,
  WorkflowAuditReport,
  GitHubAuditFindingCode,
  GitHubAuditFinding,
  GitHubAuditReport,
  InitCiWorkflowType,
  InitCiOptions,
  InitCiResult,
  FleetRepoSummary,
  FleetDoctorReport,
  WatchEvent,
  WatchOptions,
  CommentStyle,
  ResolvedSourceRepo,
  ParsedGitRemoteUrl,
} from "./types.js";
