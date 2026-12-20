import { spawnSync } from "node:child_process";
import { pruneDeadStaleLocks } from "./cache.js";
import { formatReconcilePrMarkdown } from "./changelog.js";
import { checkMounts, pullMount, pushMount } from "./engine.js";
import { PROTECTED_BRANCH_NAMES } from "./files.js";
import { assertValidBranchName, isGitRepo, resolveRefCommit, resolveSourceRepo, withGraftSession } from "./git.js";
import { normalizeRepoKey } from "./links.js";
import { readManifest } from "./manifest.js";
import type {
  CheckMountReport,
  CheckMountState,
  GraftMountConfig,
  PullMountResult,
  ReconcileMode,
  ReconcileMountResult,
  ReconcileOptions,
  ReconcileReport,
  ReconcileVerificationResult,
} from "./types.js";

const VALID_MODES = new Set<string>(["both", "pull", "push"]);
const SHA40_RE = /^[0-9a-f]{40}$/i;

function buildReconcileBranchName(branchPrefix: string | undefined, mountName: string): string {
  const cleanPrefix = String(branchPrefix || "graft/reconcile").replace(/^\/+|\/+$/g, "");
  const cleanMount =
    String(mountName || "mount")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "mount";
  const branch = `${cleanPrefix}/${cleanMount}`;
  assertValidBranchName(branch);
  if (PROTECTED_BRANCH_NAMES.has(branch)) {
    throw new Error(`Refusing to use protected branch "${branch}" for reconciliation.`);
  }
  return branch;
}

function buildReconcileGroupBranchName(
  branchPrefix: string | undefined,
  repoSpec: string,
  refBranch: string,
): string {
  const cleanPrefix = String(branchPrefix || "graft/reconcile").replace(/^\/+|\/+$/g, "");
  const normalized = normalizeRepoKey(repoSpec) || String(repoSpec || "repo");
  const lastSeg = normalized
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split(/[/:]+/)
    .filter(Boolean)
    .pop();
  const cleanRepo =
    String(lastSeg || "repo")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repo";
  let branch = `${cleanPrefix}/${cleanRepo}`;
  if (branch === refBranch || PROTECTED_BRANCH_NAMES.has(branch)) {
    branch = `${cleanPrefix}/${cleanRepo}-sync`;
  }
  assertValidBranchName(branch);
  if (PROTECTED_BRANCH_NAMES.has(branch)) {
    throw new Error(`Refusing to use protected branch "${branch}" for reconciliation.`);
  }
  return branch;
}

function buildDefaultCommitMessage(mountName: string, report: CheckMountReport): string {
  const count =
    (report.localModified?.length ?? 0) +
    (report.localAdded?.length ?? 0) +
    (report.localMissing?.length ?? 0);
  const suffix = count > 0 ? ` (${count} file${count === 1 ? "" : "s"})` : "";
  return `chore(graft): reconcile ${mountName}${suffix}`;
}

function runVerificationCommand(cwd: string, command: string): ReconcileVerificationResult {
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const combined = `${res.stdout || ""}${res.stderr || ""}`.trim();
  const truncated =
    combined.length > 8000 ? `${combined.slice(0, 4000)}\n...\n${combined.slice(-3800)}` : combined;
  return {
    ran: true,
    ok: res.status === 0 && !res.error,
    command,
    exitCode: typeof res.status === "number" ? res.status : 1,
    output: res.error ? `${res.error.message}\n${truncated}`.trim() : truncated,
  };
}

function didPullChangeLocal(pullResult: PullMountResult | null, prevLockedCommit: string | null = null): boolean {
  if (!pullResult) return false;
  return (
    pullResult.updated.length > 0 ||
    pullResult.merged.length > 0 ||
    pullResult.removed.length > 0 ||
    pullResult.conflicts.length > 0 ||
    (Boolean(pullResult.commit) && pullResult.commit !== prevLockedCommit)
  );
}

function isImmutablePinnedRef(
  cwd: string,
  mountName: string,
  mount: Partial<GraftMountConfig>,
  localOverride: string | null,
): boolean {
  const ref = String(mount?.ref || "main").trim();
  if (SHA40_RE.test(ref)) return true;
  if (ref.startsWith("refs/tags/")) return true;
  try {
    const resolved = resolveSourceRepo(cwd, mount, {
      mountName,
      fetchRemote: false,
      allowClone: false,
      localOverride,
    });
    if (isGitRepo(resolved.dir)) {
      const hasTag = Boolean(resolveRefCommit(resolved.dir, `refs/tags/${ref}`));
      const hasBranch = Boolean(
        resolveRefCommit(resolved.dir, `refs/heads/${ref}`) ||
          resolveRefCommit(resolved.dir, `refs/remotes/origin/${ref}`),
      );
      if (hasTag && !hasBranch) return true;
    }
  } catch {
    // Best-effort offline check; pushMount will validate further if needed.
  }
  return false;
}

/**
 * Autonomous bidirectional reconciliation for one or all mounts in graft.json.
 *
 * Execution order (strictly gated):
 *   Phase 1: Pull / 3-way merge all `behind` and `diverged` mounts locally.
 *   Phase 2: Run optional `verify` command BEFORE pushing anything upstream.
 *            If verification fails (exitCode = 3), abort all upstream pushes!
 *   Phase 3: Push eligible local edits to deterministic PR branches (`${branchPrefix}/${name}`).
 *
 * Safety guards:
 * - Respects per-mount `mode: "pull"` and `forked: [...]` in `graft.json`.
 * - Never pushes stale-base PR branches for immutable tag / 40-char SHA pins.
 * - Never silently propagates local file deletions upstream unless `allowDeletes: true`.
 * - Flags modify/delete divergences as conflicts (exitCode = 2) instead of silently succeeding.
 */
export function reconcileMounts(cwd: string, mountName?: string | null, opts?: ReconcileOptions): ReconcileReport;
export function reconcileMounts(cwd: string, opts: ReconcileOptions): ReconcileReport;
export function reconcileMounts(
  cwd: string,
  mountNameOrOpts: string | ReconcileOptions | null = null,
  maybeOpts: ReconcileOptions = {},
): ReconcileReport {
  const isOptsSecond = mountNameOrOpts !== null && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts = isOptsSecond ? mountNameOrOpts : maybeOpts;
  const {
    mode = "both",
    branchPrefix = "graft/reconcile",
    commitMessage = null,
    remote = false,
    forcePush = remote,
    allowDeletes = false,
    dryRun = false,
    fetchRemote = true,
    force = false,
    verify = null,
    localOverride = null,
    groupByRepo = true,
  } = opts;

  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid reconcile mode "${mode}". Expected one of: both, pull, push.`);
  }

  return withGraftSession(() => {
    if (!dryRun) pruneDeadStaleLocks();
    const manifest = readManifest(cwd);
  const initialReports = checkMounts(cwd, {
    mountName,
    fetchRemote,
    localOverride,
  });

  const mountResults: ReconcileMountResult[] = [];
  const pendingPushes: Array<{
    idx: number;
    name: string;
    repo: string;
    repoKey: string;
    ref: string;
    targetBranch: string;
    commitMsg: string;
    forcePushFlag: boolean;
    forceFlag: boolean;
    merged: boolean;
    pullRes: PullMountResult | null;
    postState: CheckMountState;
  }> = [];
  const changedMountPaths = new Set<string>();
  let changedLocal = false;
  let pushedUpstream = false;
  let hasConflicts = false;
  let hasErrors = false;

  const enrichWithPullMeta = (
    item: ReconcileMountResult,
    pullRes: PullMountResult | null,
    initial: CheckMountReport,
  ): ReconcileMountResult => {
    const sm = pullRes?.sourceManifest ?? initial.sourceManifest ?? null;
    const peerDeps = pullRes?.peerDependencies ?? initial.peerDependencies;
    const changelog = pullRes?.changelog;
    const exportDiff = pullRes?.exportDiff;
    return {
      ...item,
      ...(changelog && changelog.length > 0 ? { changelog } : {}),
      ...(exportDiff && (exportDiff.added.length > 0 || exportDiff.removed.length > 0) ? { exportDiff } : {}),
      ...(peerDeps && peerDeps.length > 0 ? { peerDependencies: peerDeps } : {}),
      ...(sm?.nativeRebuild ? { nativeRebuild: true } : {}),
      ...(sm?.notes ? { sourceNotes: sm.notes } : {}),
    };
  };

  // Phase 1: Pull / 3-way merge locally & plan upstream pushes
  for (const r of initialReports) {
    const mountConfig: Partial<GraftMountConfig> = manifest.mounts[r.name] ?? {};
    const effectiveMode: ReconcileMode = mountConfig.mode === "pull" && mode === "both" ? "pull" : mode;

    const base: ReconcileMountResult = {
      name: r.name,
      repo: r.repo,
      from: r.from,
      to: r.to,
      ref: r.ref,
      initialState: r.state,
      finalState: r.state,
      action: "noop",
      reason: null,
      pull: null,
      push: null,
      conflicts: [],
      error: null,
    };

    if (r.state === "in-sync") {
      mountResults.push(base);
      continue;
    }

    if (mountConfig.mode === "pull" && mode === "push" && !force) {
      mountResults.push({
        ...base,
        action: "skipped",
        reason: 'mount is pull-only (mode: "pull" in graft.json)',
      });
      continue;
    }

    if (r.state === "conflicted") {
      hasConflicts = true;
      mountResults.push({
        ...base,
        action: "conflict",
        reason: "Unresolved merge conflict markers present in local mount",
        conflicts: [...r.localConflicted],
      });
      continue;
    }

    if (r.state === "broken" || r.state === "source-error") {
      hasErrors = true;
      mountResults.push({
        ...base,
        action: "error",
        error: r.sourceError || `Mount "${r.name}" is in state "${r.state}"`,
      });
      continue;
    }

    let targetBranch: string;
    try {
      targetBranch = buildReconcileBranchName(branchPrefix, r.name);
      const refBranch = String(r.ref || "main").replace(/^refs\/heads\//, "");
      if (targetBranch === refBranch) {
        throw new Error(`Refusing to reconcile into tracked ref "${refBranch}".`);
      }
    } catch (err) {
      hasErrors = true;
      mountResults.push({
        ...base,
        action: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const getTrackedCount = () => {
      try {
        const latest = readManifest(cwd);
        return Object.keys(latest.mounts[r.name]?.files ?? {}).length;
      } catch {
        return Object.keys(mountConfig.files ?? {}).length;
      }
    };

    const evaluatePushEligibility = (
      checkReport: CheckMountReport,
      pullRes: PullMountResult | null = null,
    ): { eligible: true } | { eligible: false; result: ReconcileMountResult } => {
      if (effectiveMode === "pull") {
        return {
          eligible: false,
          result: {
            ...base,
            finalState: checkReport.state,
            action: pullRes ? "pulled" : "skipped",
            reason:
              mountConfig.mode === "pull"
                ? 'mount is pull-only (mode: "pull" in graft.json)'
                : "mode=pull (local edits present)",
            pull: pullRes,
          },
        };
      }
      if (isImmutablePinnedRef(cwd, r.name, mountConfig, localOverride)) {
        return {
          eligible: false,
          result: {
            ...base,
            finalState: checkReport.state,
            action: pullRes ? "pulled" : "skipped",
            reason: `mount is pinned to immutable ref "${r.ref}"; unpin or push manually`,
            pull: pullRes,
          },
        };
      }
      const missingCount = checkReport.localMissing?.length ?? 0;
      if (missingCount > 0 && !allowDeletes) {
        const trackedCount = pullRes ? getTrackedCount() : Object.keys(mountConfig.files ?? {}).length;
        if (trackedCount > 0 && missingCount >= trackedCount) {
          hasErrors = true;
          return {
            eligible: false,
            result: {
              ...base,
              finalState: checkReport.state,
              action: "error",
              pull: pullRes,
              error: `All ${missingCount} tracked file(s) in "${r.to}" were deleted locally. Pass --allow-deletes to propagate deletions upstream or run \`graft pull ${r.name} --force\` to restore.`,
            },
          };
        }
        return {
          eligible: false,
          result: {
            ...base,
            finalState: checkReport.state,
            action: pullRes ? "pulled" : "skipped",
            pull: pullRes,
            reason: `local deletion(s) detected (${checkReport.localMissing.join(", ")}); pass --allow-deletes to propagate deletions upstream`,
          },
        };
      }
      return { eligible: true };
    };

    try {
      if (r.state === "behind") {
        if (effectiveMode === "push") {
          mountResults.push({ ...base, action: "skipped", reason: "mode=push (upstream ahead)" });
          continue;
        }
        if (dryRun) {
          mountResults.push({ ...base, action: "would-pull" });
          continue;
        }
        const [pullRes] = pullMount(cwd, r.name, {
          fetchRemote: false,
          force,
          localOverride,
        });
        if (didPullChangeLocal(pullRes, r.lockedCommit)) {
          changedLocal = true;
          changedMountPaths.add(r.to);
        }
        if (pullRes.conflicts.length > 0) {
          hasConflicts = true;
          mountResults.push(
            enrichWithPullMeta(
              {
                ...base,
                finalState: "conflicted",
                action: "conflict",
                pull: pullRes,
                conflicts: [...pullRes.conflicts],
              },
              pullRes,
              r,
            ),
          );
        } else {
          const [postCheck] = checkMounts(cwd, {
            mountName: r.name,
            fetchRemote: false,
            localOverride,
          });
          if (
            postCheck.state === "behind" &&
            ((pullRes.keptLocal?.length ?? 0) > 0 || (postCheck.upstreamDeleted?.length ?? 0) > 0)
          ) {
            hasConflicts = true;
            const conflictFiles =
              (postCheck.upstreamDeleted?.length ?? 0) > 0
                ? [...postCheck.upstreamDeleted]
                : [...(pullRes.keptLocal || [])];
            mountResults.push(
              enrichWithPullMeta(
                {
                  ...base,
                  finalState: postCheck.state,
                  action: "conflict",
                  reason: "modify/delete conflict (locally forked/modified file was deleted upstream)",
                  pull: pullRes,
                  conflicts: conflictFiles,
                },
                pullRes,
                r,
              ),
            );
          } else {
            mountResults.push(
              enrichWithPullMeta(
                {
                  ...base,
                  finalState: postCheck.state,
                  action: "pulled",
                  pull: pullRes,
                },
                pullRes,
                r,
              ),
            );
          }
        }
        continue;
      }

      if (r.state === "local-edits") {
        const elig = evaluatePushEligibility(r, null);
        if (!elig.eligible) {
          mountResults.push(elig.result);
          continue;
        }
        if (dryRun) {
          mountResults.push({
            ...base,
            action: "would-push",
            reason: `target branch ${targetBranch}`,
          });
          continue;
        }
        const idx = mountResults.push({ ...base }) - 1;
        pendingPushes.push({
          idx,
          name: r.name,
          repo: r.repo,
          repoKey: normalizeRepoKey(r.repo) || r.repo,
          ref: String(r.ref || "main").replace(/^refs\/heads\//, ""),
          targetBranch,
          commitMsg: commitMessage || buildDefaultCommitMessage(r.name, r),
          forcePushFlag: forcePush,
          forceFlag: force,
          merged: false,
          pullRes: null,
          postState: "local-edits",
        });
        continue;
      }

      if (r.state === "diverged") {
        if (effectiveMode === "push") {
          if (!force) {
            mountResults.push({
              ...base,
              action: "skipped",
              reason: "diverged (run with --mode both or pull first before pushing)",
            });
            continue;
          }
          const elig = evaluatePushEligibility(r, null);
          if (!elig.eligible) {
            mountResults.push(elig.result);
            continue;
          }
          if (dryRun) {
            mountResults.push({
              ...base,
              action: "would-push",
              reason: `force push to ${targetBranch}`,
            });
            continue;
          }
          const idx = mountResults.push({ ...base }) - 1;
          pendingPushes.push({
            idx,
            name: r.name,
            repo: r.repo,
            repoKey: normalizeRepoKey(r.repo) || r.repo,
            ref: String(r.ref || "main").replace(/^refs\/heads\//, ""),
            targetBranch,
            commitMsg: commitMessage || buildDefaultCommitMessage(r.name, r),
            forcePushFlag: forcePush,
            forceFlag: true,
            merged: false,
            pullRes: null,
            postState: "diverged",
          });
          continue;
        }

        if (dryRun) {
          mountResults.push({
            ...base,
            action: effectiveMode === "both" ? "would-merge-and-push" : "would-pull",
            reason:
              effectiveMode === "both"
                ? `3-way merge then push to ${targetBranch} if edits remain`
                : "3-way merge pull",
          });
          continue;
        }

        // Step 1: Real Git 3-way merge pull first!
        const [pullRes] = pullMount(cwd, r.name, {
          fetchRemote: false,
          force,
          localOverride,
        });
        if (didPullChangeLocal(pullRes, r.lockedCommit)) {
          changedLocal = true;
          changedMountPaths.add(r.to);
        }
        if (pullRes.conflicts.length > 0) {
          hasConflicts = true;
          mountResults.push(
            enrichWithPullMeta(
              {
                ...base,
                finalState: "conflicted",
                action: "conflict",
                pull: pullRes,
                conflicts: [...pullRes.conflicts],
              },
              pullRes,
              r,
            ),
          );
          continue;
        }

        // Step 2: Re-check after clean 3-way merge
        const [postCheck] = checkMounts(cwd, {
          mountName: r.name,
          fetchRemote: false,
          localOverride,
        });

        // Modify/delete conflict (file edited or forked locally but deleted upstream -> still diverged or behind!)
        if (
          postCheck.state === "diverged" ||
          (postCheck.state === "behind" &&
            ((pullRes.keptLocal?.length ?? 0) > 0 || (postCheck.upstreamDeleted?.length ?? 0) > 0))
        ) {
          hasConflicts = true;
          const conflictFiles =
            (postCheck.upstreamDeleted?.length ?? 0) > 0
              ? [...postCheck.upstreamDeleted]
              : [...(pullRes.keptLocal || [])];
          mountResults.push(
            enrichWithPullMeta(
              {
                ...base,
                finalState: postCheck.state,
                action: "conflict",
                reason: "modify/delete conflict (file modified/forked locally but deleted upstream)",
                pull: pullRes,
                conflicts: conflictFiles,
              },
              pullRes,
              r,
            ),
          );
          continue;
        }

        if (postCheck.state === "local-edits") {
          const elig = evaluatePushEligibility(postCheck, pullRes);
          if (!elig.eligible) {
            mountResults.push(enrichWithPullMeta(elig.result, pullRes, r));
            continue;
          }
          const idx =
            mountResults.push(
              enrichWithPullMeta(
                {
                  ...base,
                  finalState: postCheck.state,
                  action: "pulled",
                  pull: pullRes,
                },
                pullRes,
                r,
              ),
            ) - 1;
          pendingPushes.push({
            idx,
            name: r.name,
            repo: r.repo,
            repoKey: normalizeRepoKey(r.repo) || r.repo,
            ref: String(r.ref || "main").replace(/^refs\/heads\//, ""),
            targetBranch,
            commitMsg: commitMessage || buildDefaultCommitMessage(r.name, postCheck),
            forcePushFlag: forcePush,
            forceFlag: force,
            merged: true,
            pullRes,
            postState: postCheck.state,
          });
        } else {
          mountResults.push(
            enrichWithPullMeta(
              {
                ...base,
                finalState: postCheck.state,
                action: "pulled",
                pull: pullRes,
              },
              pullRes,
              r,
            ),
          );
        }
      }
    } catch (err) {
      hasErrors = true;
      mountResults.push({
        ...base,
        action: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Reflect grouped branch target in dry-run output when 2+ mounts share an upstream (repo, ref)
  if (dryRun && groupByRepo) {
    const dryPushGroups = new Map<string, ReconcileMountResult[]>();
    for (const m of mountResults) {
      if (m.action === "would-push" || m.action === "would-merge-and-push") {
        const refBranch = String(m.ref || "main").replace(/^refs\/heads\//, "");
        const key = `${normalizeRepoKey(m.repo) || m.repo}::${refBranch}`;
        const list = dryPushGroups.get(key) ?? [];
        list.push(m);
        dryPushGroups.set(key, list);
      }
    }
    for (const group of dryPushGroups.values()) {
      if (group.length < 2) continue;
      const refBranch = String(group[0].ref || "main").replace(/^refs\/heads\//, "");
      const groupBranch = buildReconcileGroupBranchName(branchPrefix, group[0].repo, refBranch);
      for (const m of group) {
        m.reason =
          m.action === "would-merge-and-push"
            ? `3-way merge then push grouped to ${groupBranch} if edits remain`
            : `grouped target branch ${groupBranch}`;
      }
    }
  }

  // Phase 2: Run optional `--verify` BEFORE pushing anything upstream!
  let verification: ReconcileVerificationResult | null = null;
  if (verify && !dryRun && !hasConflicts && !hasErrors && (changedLocal || pendingPushes.length > 0)) {
    verification = runVerificationCommand(cwd, verify);
  }

  // Phase 3: Execute upstream pushes ONLY if verification passed (or was omitted) and no conflicts/errors
  if (!hasConflicts && !hasErrors && (!verification || verification.ok)) {
    const pushGroups: Array<typeof pendingPushes> = [];
    if (groupByRepo) {
      const byKey = new Map<string, typeof pendingPushes>();
      for (const p of pendingPushes) {
        const key = `${p.repoKey}::${p.ref}::${p.forcePushFlag ? "1" : "0"}::${p.forceFlag ? "1" : "0"}`;
        let list = byKey.get(key);
        if (!list) {
          list = [];
          byKey.set(key, list);
          pushGroups.push(list);
        }
        list.push(p);
      }
    } else {
      for (const p of pendingPushes) pushGroups.push([p]);
    }

    for (const group of pushGroups) {
      if (group.length >= 2 && groupByRepo) {
        try {
          const groupBranch = buildReconcileGroupBranchName(branchPrefix, group[0].repo, group[0].ref);
          const commitMessages: Record<string, string> = {};
          for (const p of group) commitMessages[p.name] = p.commitMsg;
          const pushResults = pushMount(cwd, null, {
            mountNames: group.map((p) => p.name),
            branch: groupBranch,
            commitMessages,
            remote,
            forcePush: group[0].forcePushFlag,
            force: group[0].forceFlag,
            localOverride,
          });
          const byName = new Map(pushResults.map((res) => [res.name, res]));
          for (const p of group) {
            const pushRes = byName.get(p.name);
            if (!pushRes) continue;
            if (pushRes.committed || pushRes.remotePushed || pushRes.remoteUpToDate) {
              pushedUpstream = true;
            }
            mountResults[p.idx] = {
              ...mountResults[p.idx],
              finalState: pushRes.pushedToTrackedRef ? "in-sync" : p.postState,
              action: p.merged ? "merged-and-pushed" : "pushed",
              pull: p.pullRes,
              push: pushRes,
            };
          }
        } catch (err) {
          hasErrors = true;
          const msg = err instanceof Error ? err.message : String(err);
          for (const p of group) {
            mountResults[p.idx] = {
              ...mountResults[p.idx],
              action: "error",
              error: msg,
            };
          }
        }
        continue;
      }

      const p = group[0];
      try {
        const [pushRes] = pushMount(cwd, p.name, {
          branch: p.targetBranch,
          commitMessage: p.commitMsg,
          remote,
          forcePush: p.forcePushFlag,
          force: p.forceFlag,
          localOverride,
        });
        if (pushRes.committed || pushRes.remotePushed || pushRes.remoteUpToDate) {
          pushedUpstream = true;
        }
        mountResults[p.idx] = {
          ...mountResults[p.idx],
          finalState: pushRes.pushedToTrackedRef ? "in-sync" : p.postState,
          action: p.merged ? "merged-and-pushed" : "pushed",
          pull: p.pullRes,
          push: pushRes,
        };
      } catch (err) {
        hasErrors = true;
        mountResults[p.idx] = {
          ...mountResults[p.idx],
          action: "error",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  } else if (pendingPushes.length > 0) {
    const abortReason =
      verification && !verification.ok
        ? "aborted upstream push because --verify failed"
        : hasConflicts
          ? "aborted upstream push because another mount has merge conflicts"
          : "aborted upstream push because another mount encountered an error";
    for (const p of pendingPushes) {
      mountResults[p.idx] = {
        ...mountResults[p.idx],
        action: p.merged ? "pulled" : "skipped",
        reason: abortReason,
      };
    }
  }

  let exitCode: 0 | 1 | 2 | 3 = 0;
  if (hasErrors) {
    exitCode = 1;
  } else if (hasConflicts) {
    exitCode = 2;
  } else if (verification && !verification.ok) {
    exitCode = 3;
  }

  const stagedPaths = changedLocal ? ["graft.json", ...[...changedMountPaths].sort((a, b) => a.localeCompare(b))] : [];
  const hasPeerDependencyIssues = mountResults.some(
    (m) => m.peerDependencies?.some((d) => d.status !== "ok") ?? false,
  );
  const requiresNativeRebuild = mountResults.some(
    (m) =>
      Boolean(m.nativeRebuild) &&
      (m.action === "pulled" ||
        m.action === "merged-and-pushed" ||
        m.action === "would-pull" ||
        m.action === "would-merge-and-push"),
  );

  const report: ReconcileReport = {
    ok: exitCode === 0,
    exitCode,
    mode,
    dryRun,
    changedLocal,
    pushedUpstream,
    hasConflicts,
    hasErrors,
    hasPeerDependencyIssues,
    requiresNativeRebuild,
    stagedPaths,
    mounts: mountResults,
    verification,
  };
  const prMeta = formatReconcilePrMarkdown(report);
  report.prTitle = prMeta.title;
  report.prBody = prMeta.body;
  return report;
  });
}
