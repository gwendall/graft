import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { normalizePosixRel } from "./files.js";
import type { GraftManifest } from "./types.js";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const HEX16_RE = /^[0-9a-f]{16}$/i;
const SYNC_STATE_COMMENT_RE = /<!--\s*graft-sync-state:v1\s+(\{[\s\S]*?\})\s*-->/g;

export interface CiSyncTargetState {
  state: "behind" | "diverged";
  upstreamCommit: string;
}

export interface CiSyncStateV1 {
  v: 1;
  exitCode: 0 | 2 | 3;
  mode: string;
  mountFilter: string;
  configHash: string;
  baseSha: string;
  mountsTreeHash: string;
  headTree: string;
  hasPeerDepIssues: boolean;
  targets: Record<string, CiSyncTargetState>;
}

export interface OpenPrCheckMount {
  name: string;
  state: string;
  to?: string;
  upstreamCommit?: string | null;
}

export interface EvaluateOpenPrInput {
  eventName: string;
  mode: string;
  mountFilter: string;
  configHash: string;
  baseSha: string;
  mountsTreeHash: string;
  reports: OpenPrCheckMount[];
  pr: {
    number: number | string;
    url: string;
    draft: boolean;
    mergeableState: string | null;
    body: string | null;
  };
  remoteTree: string | null;
  legacyManifestMatches?: boolean;
}

export type EvaluateOpenPrDecision =
  | {
      action: "skip";
      reason: "manual-branch-edits" | "clean-pr-up-to-date" | "draft-state-unchanged";
      tryAutoMerge: boolean;
      message: string;
    }
  | {
      action: "proceed";
      reason: string;
    };

export function computeCiConfigHash(config: {
  verify?: string | null;
  postSyncCommand?: string | null;
  extraStagePaths?: string | null;
}): string {
  const payload = JSON.stringify({
    verify: String(config.verify ?? "").trim(),
    postSyncCommand: String(config.postSyncCommand ?? "").trim(),
    extraStagePaths: String(config.extraStagePaths ?? "").trim(),
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function defaultResolveGitOid(cwd: string, spec: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--verify", spec], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return SHA40_RE.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Computes a deterministic 16-hex hash covering `HEAD:graft.json` and the `HEAD` tree OIDs
 * of all provided mount destination paths. Used to invalidate `[CONFLICT]` skips only when
 * `graft.json` or one of the conflicted/drifted mount directories changes on the base branch.
 */
export function computeMountsTreeHash(
  cwd: string,
  mountToPaths: string[],
  resolveOid: (spec: string) => string | null = (spec) => defaultResolveGitOid(cwd, spec),
): string {
  const normalizedPaths = [
    ...new Set(
      mountToPaths
        .map((p) => normalizePosixRel(p))
        .filter((p) => p.length > 0 && p !== "."),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const entries: Array<[string, string]> = [
    ["graft.json", resolveOid("HEAD:graft.json") ?? "missing"],
  ];
  for (const rel of normalizedPaths) {
    entries.push([rel, resolveOid(`HEAD:${rel}`) ?? "missing"]);
  }
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

export function buildCiSyncTargets(
  reports: OpenPrCheckMount[],
  overrideCommits?: Record<string, string | null | undefined>,
): Record<string, CiSyncTargetState> {
  const targets: Record<string, CiSyncTargetState> = {};
  const sorted = [...reports].sort((a, b) => a.name.localeCompare(b.name));
  for (const r of sorted) {
    if (r.state !== "behind" && r.state !== "diverged") continue;
    const rawCommit = overrideCommits?.[r.name] ?? r.upstreamCommit ?? "";
    const commit = String(rawCommit).trim().toLowerCase();
    if (!SHA40_RE.test(commit)) continue;
    targets[r.name] = {
      state: r.state,
      upstreamCommit: commit,
    };
  }
  return targets;
}

function targetsEqual(
  a: Record<string, CiSyncTargetState>,
  b: Record<string, CiSyncTargetState>,
): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (k !== bKeys[i]) return false;
    if (a[k].state !== b[k].state) return false;
    if (a[k].upstreamCommit.toLowerCase() !== b[k].upstreamCommit.toLowerCase()) return false;
  }
  return true;
}

export function formatSyncStateComment(state: CiSyncStateV1): string {
  const normalizedTargets: Record<string, CiSyncTargetState> = {};
  for (const key of Object.keys(state.targets).sort()) {
    normalizedTargets[key] = {
      state: state.targets[key].state,
      upstreamCommit: state.targets[key].upstreamCommit.toLowerCase(),
    };
  }
  const canonical: CiSyncStateV1 = {
    v: 1,
    exitCode: state.exitCode,
    mode: state.mode,
    mountFilter: state.mountFilter,
    configHash: state.configHash.toLowerCase(),
    baseSha: state.baseSha.toLowerCase(),
    mountsTreeHash: state.mountsTreeHash.toLowerCase(),
    headTree: state.headTree.toLowerCase(),
    hasPeerDepIssues: Boolean(state.hasPeerDepIssues),
    targets: normalizedTargets,
  };
  return `<!-- graft-sync-state:v1 ${JSON.stringify(canonical)} -->`;
}

export function stripSyncStateComment(body: string): string {
  return String(body ?? "")
    .replace(/\n*<!--\s*graft-sync-state:v1\s+\{[\s\S]*?\}\s*-->\s*/g, "\n")
    .replace(/\n+$/, "");
}

export function appendSyncStateComment(body: string, state: CiSyncStateV1): string {
  const clean = stripSyncStateComment(body);
  const marker = formatSyncStateComment(state);
  return clean ? `${clean}\n\n${marker}\n` : `${marker}\n`;
}

/**
 * Strictly parses the last `<!-- graft-sync-state:v1 {...} -->` marker in a PR body.
 * Fails closed (returns `null`) on missing, malformed, or schema-invalid payloads.
 */
export function parseSyncStateComment(body: string | null | undefined): CiSyncStateV1 | null {
  if (!body || typeof body !== "string") return null;
  let lastPayload: string | null = null;
  for (const m of body.matchAll(SYNC_STATE_COMMENT_RE)) {
    if (m[1]) lastPayload = m[1];
  }
  if (!lastPayload) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastPayload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  if (obj.v !== 1) return null;
  if (obj.exitCode !== 0 && obj.exitCode !== 2 && obj.exitCode !== 3) return null;
  if (typeof obj.mode !== "string" || typeof obj.mountFilter !== "string") return null;
  if (typeof obj.configHash !== "string" || !HEX16_RE.test(obj.configHash)) return null;
  if (typeof obj.baseSha !== "string" || !SHA40_RE.test(obj.baseSha)) return null;
  if (typeof obj.mountsTreeHash !== "string" || !HEX16_RE.test(obj.mountsTreeHash)) return null;
  if (typeof obj.headTree !== "string" || !SHA40_RE.test(obj.headTree)) return null;
  if (typeof obj.hasPeerDepIssues !== "boolean") return null;
  if (!obj.targets || typeof obj.targets !== "object" || Array.isArray(obj.targets)) return null;

  const targets: Record<string, CiSyncTargetState> = {};
  for (const [mountName, rawVal] of Object.entries(obj.targets as Record<string, unknown>)) {
    if (!mountName || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) return null;
    const entry = rawVal as Record<string, unknown>;
    if (entry.state !== "behind" && entry.state !== "diverged") return null;
    if (typeof entry.upstreamCommit !== "string" || !SHA40_RE.test(entry.upstreamCommit)) return null;
    targets[mountName] = {
      state: entry.state,
      upstreamCommit: entry.upstreamCommit.toLowerCase(),
    };
  }

  return {
    v: 1,
    exitCode: obj.exitCode,
    mode: obj.mode,
    mountFilter: obj.mountFilter,
    configHash: obj.configHash.toLowerCase(),
    baseSha: obj.baseSha.toLowerCase(),
    mountsTreeHash: obj.mountsTreeHash.toLowerCase(),
    headTree: obj.headTree.toLowerCase(),
    hasPeerDepIssues: obj.hasPeerDepIssues,
    targets,
  };
}

export function hasManualBranchEdits(
  prBody: string | null | undefined,
  remoteTree: string | null | undefined,
): boolean {
  const state = parseSyncStateComment(prBody);
  if (!state) return false;
  if (!remoteTree || !SHA40_RE.test(remoteTree)) return false;
  return remoteTree.toLowerCase() !== state.headTree.toLowerCase();
}

function normalizedList(arr: string[] | undefined): string {
  return JSON.stringify([...(arr ?? [])].sort());
}

/**
 * Checks whether an existing PR branch's `graft.json` already matches the local manifest's
 * mount configuration (`from`, `to`, `ref`, `mode`, `exclude`, `forked`) and locks every
 * `behind` mount to the exact `upstreamCommit`.
 */
export function manifestsMatchOpenCleanPr(
  branchManifest: GraftManifest | null | undefined,
  localManifest: GraftManifest | null | undefined,
  reports: OpenPrCheckMount[],
): boolean {
  if (!branchManifest?.mounts || !localManifest?.mounts || reports.length === 0) return false;
  return reports.every((r) => {
    const bm = branchManifest.mounts[r.name];
    const lm = localManifest.mounts[r.name];
    if (!bm || !lm) return false;
    if (bm.from !== lm.from || bm.to !== lm.to || bm.ref !== lm.ref) return false;
    if ((bm.mode ?? "both") !== (lm.mode ?? "both")) return false;
    if (normalizedList(bm.exclude) !== normalizedList(lm.exclude)) return false;
    if (normalizedList(bm.forked) !== normalizedList(lm.forked)) return false;
    if (r.state === "behind") {
      return Boolean(r.upstreamCommit) && bm.commit === r.upstreamCommit;
    }
    return bm.commit === lm.commit;
  });
}

/**
 * Pure decision engine for the `precheck` open-PR fast-path in `action.yml`.
 */
export function evaluateOpenPrSkip(input: EvaluateOpenPrInput): EvaluateOpenPrDecision {
  const {
    eventName,
    mode,
    mountFilter,
    configHash,
    baseSha,
    mountsTreeHash,
    reports,
    pr,
    remoteTree,
    legacyManifestMatches,
  } = input;

  const state = parseSyncStateComment(pr.body);

  // Guard 1: Always protect manual commits pushed onto the sync PR branch (even on workflow_dispatch)
  if (state && remoteTree && SHA40_RE.test(remoteTree) && remoteTree.toLowerCase() !== state.headTree.toLowerCase()) {
    return {
      action: "skip",
      reason: "manual-branch-edits",
      tryAutoMerge: false,
      message: `Open consumer PR #${pr.number} (${pr.url}) has manual commits on its branch (tree changed since last Graft push); skipping automated reconcile to preserve manual edits.`,
    };
  }

  // Guard 2: Manual workflow_dispatch explicitly requests a fresh run/retry
  if (eventName === "workflow_dispatch") {
    return { action: "proceed", reason: "workflow_dispatch forces fresh reconciliation" };
  }

  const nonSync = reports.filter((r) => r.state !== "in-sync");
  if (nonSync.length === 0) {
    return { action: "proceed", reason: "no non-sync mounts reported" };
  }

  // Guard 3: Never skip if any mount has local-edits, broken, conflicted (on base), or source-error
  if (!nonSync.every((r) => r.state === "behind" || r.state === "diverged")) {
    return { action: "proceed", reason: "at least one mount requires upstream push or error handling" };
  }
  if (!nonSync.every((r) => typeof r.upstreamCommit === "string" && SHA40_RE.test(r.upstreamCommit))) {
    return { action: "proceed", reason: "missing valid upstreamCommit for drifted mount" };
  }

  const currentTargets = buildCiSyncTargets(reports);

  // Path 1: Clean, non-draft consumer PR (only purely `behind` mounts, non-dirty)
  if (!pr.draft) {
    if (pr.mergeableState === "dirty") {
      return { action: "proceed", reason: "open clean PR is dirty and needs rebase/re-reconcile" };
    }
    if (!nonSync.every((r) => r.state === "behind")) {
      return { action: "proceed", reason: "diverged mount present while clean PR is open" };
    }
    if (state) {
      const configMatches =
        state.exitCode === 0 &&
        !state.hasPeerDepIssues &&
        state.mode === mode &&
        state.mountFilter === mountFilter &&
        state.configHash === configHash.toLowerCase() &&
        targetsEqual(state.targets, currentTargets) &&
        legacyManifestMatches !== false;
      if (configMatches) {
        return {
          action: "skip",
          reason: "clean-pr-up-to-date",
          tryAutoMerge: true,
          message: `Open consumer PR #${pr.number} (${pr.url}) already matches upstream HEAD for all mounts; skipping redundant install and verify.`,
        };
      }
      return { action: "proceed", reason: "open clean PR state or manifest config changed" };
    }
    if (legacyManifestMatches === true) {
      return {
        action: "skip",
        reason: "clean-pr-up-to-date",
        tryAutoMerge: true,
        message: `Open consumer PR #${pr.number} (${pr.url}) already matches upstream HEAD for all mounts; skipping redundant install and verify.`,
      };
    }
    return { action: "proceed", reason: "legacy clean PR manifest does not match upstream HEAD" };
  }

  // Path 2: Draft consumer PR ([CONFLICT], [VERIFY FAILED], [DEPS REQUIRED], or manually drafted)
  if (!state) {
    return { action: "proceed", reason: "open draft PR has no graft-sync-state:v1 marker yet" };
  }
  if (
    state.mode !== mode ||
    state.mountFilter !== mountFilter ||
    state.configHash !== configHash.toLowerCase() ||
    !targetsEqual(state.targets, currentTargets)
  ) {
    return { action: "proceed", reason: "draft PR mode, config, or upstream targets changed" };
  }

  if (state.exitCode === 2 && !state.hasPeerDepIssues) {
    // [CONFLICT]: only invalidate on base branch if graft.json or drifted mount trees changed
    if (state.mountsTreeHash === mountsTreeHash.toLowerCase()) {
      return {
        action: "skip",
        reason: "draft-state-unchanged",
        tryAutoMerge: false,
        message: `Open [CONFLICT] draft PR #${pr.number} (${pr.url}) already reflects current mount trees and upstream commits; skipping redundant install and reconcile.`,
      };
    }
    return { action: "proceed", reason: "base branch graft.json or conflicted mount tree changed" };
  }

  // [VERIFY FAILED] (exitCode === 3), [DEPS REQUIRED] (hasPeerDepIssues), or manually drafted PR:
  // invalidate on ANY commit to base branch so consumer test/dep fixes are re-verified immediately.
  if (state.baseSha === baseSha.toLowerCase()) {
    const label =
      state.exitCode === 3
        ? "[VERIFY FAILED]"
        : state.hasPeerDepIssues
          ? "[DEPS REQUIRED]"
          : "draft";
    return {
      action: "skip",
      reason: "draft-state-unchanged",
      tryAutoMerge: false,
      message: `Open ${label} PR #${pr.number} (${pr.url}) already reflects current base SHA and upstream commits; skipping redundant install and verify.`,
    };
  }

  return { action: "proceed", reason: "base branch advanced since draft PR was last verified" };
}
