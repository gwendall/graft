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
  peerDepsFrom?: string | string[];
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

export interface GraftSourceManifest {
  version: number;
  peerDependencies?: Record<string, string>;
  defaultExclude?: string[];
  nativeRebuild?: boolean;
  notes?: string;
}

export type PeerDependencyStatus = "ok" | "missing" | "incompatible";

export interface PeerDependencyCheckResult {
  name: string;
  required: string;
  installed: string | null;
  status: PeerDependencyStatus;
  packageJson: string | null;
}

export interface UpstreamCommitSummary {
  sha: string;
  shortSha: string;
  date: string;
  author: string;
  subject: string;
}

export interface ExportDiffSummary {
  added: string[];
  removed: string[];
}

export interface PullMountResult {
  name: string;
  commit: string;
  previousCommit?: string | null;
  resolvedVia: string;
  sourceNote: string | null;
  updated: string[];
  merged: string[];
  conflicts: string[];
  keptLocal: string[];
  removed: string[];
  sourceManifest?: GraftSourceManifest | null;
  peerDependencies?: PeerDependencyCheckResult[];
  changelog?: UpstreamCommitSummary[];
  exportDiff?: ExportDiffSummary;
}

export interface PushMountOptions {
  mountName?: string | null;
  mountNames?: string[] | null;
  branch?: string | null;
  commitMessage?: string | null;
  commitMessages?: Record<string, string> | null;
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
  /** Group multi-mount upstream pushes targeting the same (repo, ref) onto one atomic PR branch (default: true). */
  groupByRepo?: boolean;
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
  changelog?: UpstreamCommitSummary[];
  exportDiff?: ExportDiffSummary;
  peerDependencies?: PeerDependencyCheckResult[];
  nativeRebuild?: boolean;
  sourceNotes?: string | null;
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
  hasPeerDependencyIssues?: boolean;
  requiresNativeRebuild?: boolean;
  stagedPaths?: string[];
  prTitle?: string;
  prBody?: string;
  mounts: ReconcileMountResult[];
  verification: ReconcileVerificationResult | null;
}

export type CheckMountState =
  | "in-sync"
  | "behind"
  | "local-edits"
  | "diverged"
  | "conflicted"
  | "broken"
  | "source-error";

export interface CheckMountReport {
  name: string;
  state: CheckMountState;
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
  sourceManifest?: GraftSourceManifest | null;
  peerDependencies?: PeerDependencyCheckResult[];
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
  treeOid?: string | null;
  exists: boolean;
  isGitTree: true;
  files: string[];
  prefetch(rels: string[]): void;
  readFile(rel: string): Buffer;
  getBlobOid?(rel: string): string | null;
  getMode(rel: string): number;
  hasExactFile(rel: string): boolean;
  findCaseInsensitiveFile(rel: string): string | null;
}

export type WorkflowFindingCode =
  | "outdated-graft-action"
  | "deprecated-node20-action"
  | "setup-node-cache-with-conditional-install"
  | "fragile-force-with-lease"
  | "graphql-pr-edit"
  | "custom-sync-script";

export interface WorkflowFinding {
  file: string;
  line: number;
  severity: "warning" | "info";
  code: WorkflowFindingCode;
  message: string;
  fixable: boolean;
}

export interface WorkflowActionRef {
  file: string;
  line: number;
  action: string;
  ref: string;
  shaPinned: boolean;
  commentVersion: string | null;
}

export interface WorkflowAuditReport {
  scannedFiles: number;
  graftWorkflowFiles: string[];
  actionRefs: WorkflowActionRef[];
  usesAutoMerge: boolean;
  referencedSecrets: string[];
  prBranches: string[];
  findings: WorkflowFinding[];
}

export type GitHubAuditFindingCode =
  | "auto-merge-disabled"
  | "delete-branch-disabled"
  | "missing-secret"
  | "orphan-sync-pr";

export interface GitHubAuditFinding {
  code: GitHubAuditFindingCode;
  severity: "warning" | "info";
  message: string;
  fixable: boolean;
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  secretName?: string;
}

export interface GitHubAuditReport {
  available: boolean;
  repo: string | null;
  allowAutoMerge: boolean | null;
  deleteBranchOnMerge: boolean | null;
  findings: GitHubAuditFinding[];
  error: string | null;
}

export interface DoctorOptions {
  fetchRemote?: boolean;
  github?: boolean;
}

export interface DoctorFixOptions {
  github?: boolean;
  pinMajor?: boolean;
  dryRun?: boolean;
}

export interface DoctorFixAction {
  kind:
    | "prune-stale-locks"
    | "remove-dead-machine-link"
    | "remove-dead-project-link"
    | "upgrade-graft-action"
    | "upgrade-node24-action"
    | "remove-setup-node-cache"
    | "enable-repo-auto-merge"
    | "enable-delete-branch-on-merge"
    | "close-orphan-sync-pr";
  target: string;
  description: string;
  applied: boolean;
}

export interface DoctorFixReport {
  ok: boolean;
  dryRun: boolean;
  actions: DoctorFixAction[];
  warnings: string[];
  errors: string[];
}

export type InitCiWorkflowType = "reconcile" | "fanout";

export interface InitCiOptions {
  type?: InitCiWorkflowType;
  pinMajor?: boolean;
  verify?: string | null;
  installCommand?: string | null;
  tokenSecret?: string | null;
  sshKeySecret?: string | null;
  mount?: string | null;
  branch?: string | null;
  autoMerge?: boolean;
  autoMergeUpstream?: boolean;
  force?: boolean;
  dryRun?: boolean;
}

export interface InitCiResult {
  type: InitCiWorkflowType;
  path: string;
  written: boolean;
  dryRun: boolean;
  detectedPackageManager: "pnpm" | "bun" | "npm" | "cargo" | "none";
  detectedVerify: string | null;
  detectedInstall: string | null;
  actionRef: string;
  content: string;
}

export interface FleetRepoSummary {
  dir: string;
  ok: boolean;
  mountCount: number;
  states: Record<string, number>;
  warningCount: number;
  errorCount: number;
  workflowFindingCount: number;
  warnings: string[];
  errors: string[];
}

export interface FleetDoctorReport {
  ok: boolean;
  root: string;
  repos: FleetRepoSummary[];
  totals: {
    repos: number;
    healthyRepos: number;
    mounts: number;
    warnings: number;
    errors: number;
    workflowFindings: number;
  };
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
  workflows?: WorkflowAuditReport;
  github?: GitHubAuditReport;
  warnings: string[];
  errors: string[];
}

export interface WatchEvent {
  type:
    | "watching"
    | "synced"
    | "removed"
    | "skipped-dirty"
    | "manifest-deferred"
    | "source-missing"
    | "source-restored"
    | "error";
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

export type CommentStyle = "line" | "dash" | "block" | "hash" | "html" | "jsx";

export interface ResolvedSourceRepo {
  dir: string;
  isLocalCheckout: boolean;
  resolvedVia: string;
  sourceNote?: string | null;
}

export interface ParsedGitRemoteUrl {
  scheme: string;
  user: string;
  host: string;
  port: string;
  path: string;
}

export interface SyncUpstreamSource {
  isGitTree: boolean;
  commit: string | null;
  treeOid?: string | null;
  exists: boolean;
  srcLabel: string;
  files: string[];
  readFile(rel: string): Buffer;
  getBlobOid?(rel: string): string | null;
  prefetch(rels: string[]): void;
  hasExactFile(rel: string): boolean;
  findCaseInsensitiveFile(rel: string): string | null;
  getMode(rel: string): number;
}
