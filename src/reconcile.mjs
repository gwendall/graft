import { spawnSync } from "node:child_process";
import { checkMounts, pullMount, pushMount } from "./engine.mjs";

const VALID_MODES = new Set(["both", "pull", "push"]);

function buildReconcileBranchName(branchPrefix, mountName) {
  const cleanPrefix = String(branchPrefix || "graft/reconcile").replace(/^\/+|\/+$/g, "");
  const cleanMount = String(mountName || "mount")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "mount";
  return `${cleanPrefix}/${cleanMount}`;
}

function buildDefaultCommitMessage(mountName, report) {
  const count =
    (report.localModified?.length ?? 0) +
    (report.localAdded?.length ?? 0) +
    (report.localMissing?.length ?? 0);
  const suffix = count > 0 ? ` (${count} file${count === 1 ? "" : "s"})` : "";
  return `chore(graft): reconcile ${mountName}${suffix}`;
}

function runVerificationCommand(cwd, command) {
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

function didPullChangeLocal(pullResult, prevLockedCommit = null) {
  if (!pullResult) return false;
  return (
    pullResult.updated.length > 0 ||
    pullResult.merged.length > 0 ||
    pullResult.removed.length > 0 ||
    pullResult.conflicts.length > 0 ||
    (Boolean(pullResult.commit) && pullResult.commit !== prevLockedCommit)
  );
}

/**
 * Autonomous bidirectional reconciliation for one or all mounts in graft.json.
 *
 * State machine per mount:
 * - in-sync       -> noop
 * - behind        -> pull (if mode !== "push")
 * - local-edits   -> push to deterministic PR branch `${branchPrefix}/${name}` (if mode !== "pull")
 * - diverged      -> 3-way merge pull first; if clean & mode === "both" & local edits remain, push upstream!
 *                    If 3-way merge produces conflicts, STOP and report conflict (exitCode = 2).
 * - conflicted    -> report conflict (exitCode = 2)
 * - broken/error  -> report error (exitCode = 1)
 *
 * Optional `verify` command runs after clean local pulls/merges; failure sets exitCode = 3.
 */
export function reconcileMounts(cwd, mountNameOrOpts = null, maybeOpts = {}) {
  const isOptsSecond = mountNameOrOpts && typeof mountNameOrOpts === "object";
  const mountName = isOptsSecond ? (mountNameOrOpts.mountName ?? null) : mountNameOrOpts;
  const opts = isOptsSecond ? mountNameOrOpts : maybeOpts;
  const {
    mode = "both",
    branchPrefix = "graft/reconcile",
    commitMessage = null,
    remote = false,
    forcePush = remote,
    dryRun = false,
    fetchRemote = true,
    force = false,
    verify = null,
    localOverride = null,
  } = opts;

  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid reconcile mode "${mode}". Expected one of: both, pull, push.`);
  }

  const initialReports = checkMounts(cwd, {
    mountName,
    fetchRemote,
    localOverride,
  });

  const mountResults = [];
  let changedLocal = false;
  let pushedUpstream = false;
  let hasConflicts = false;
  let hasErrors = false;

  for (const r of initialReports) {
    const base = {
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

    const targetBranch = buildReconcileBranchName(branchPrefix, r.name);
    const effectiveCommit = commitMessage || buildDefaultCommitMessage(r.name, r);

    try {
      if (r.state === "behind") {
        if (mode === "push") {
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
        if (didPullChangeLocal(pullRes, r.lockedCommit)) changedLocal = true;
        if (pullRes.conflicts.length > 0) {
          hasConflicts = true;
          mountResults.push({
            ...base,
            finalState: "conflicted",
            action: "conflict",
            pull: pullRes,
            conflicts: [...pullRes.conflicts],
          });
        } else {
          mountResults.push({
            ...base,
            finalState: "in-sync",
            action: "pulled",
            pull: pullRes,
          });
        }
        continue;
      }

      if (r.state === "local-edits") {
        if (mode === "pull") {
          mountResults.push({ ...base, action: "skipped", reason: "mode=pull (local edits present)" });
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
        const [pushRes] = pushMount(cwd, r.name, {
          branch: targetBranch,
          commitMessage: effectiveCommit,
          remote,
          forcePush,
          force,
          localOverride,
        });
        if (pushRes.committed || pushRes.remotePushed || pushRes.remoteUpToDate) {
          pushedUpstream = true;
        }
        mountResults.push({
          ...base,
          finalState: pushRes.pushedToTrackedRef ? "in-sync" : "local-edits",
          action: "pushed",
          push: pushRes,
        });
        continue;
      }

      if (r.state === "diverged") {
        if (mode === "push") {
          if (!force) {
            mountResults.push({
              ...base,
              action: "skipped",
              reason: "diverged (run with --mode both or pull first before pushing)",
            });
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
          const [pushRes] = pushMount(cwd, r.name, {
            branch: targetBranch,
            commitMessage: effectiveCommit,
            remote,
            forcePush,
            force: true,
            localOverride,
          });
          if (pushRes.committed || pushRes.remotePushed || pushRes.remoteUpToDate) {
            pushedUpstream = true;
          }
          mountResults.push({
            ...base,
            finalState: "diverged",
            action: "pushed",
            push: pushRes,
          });
          continue;
        }

        if (dryRun) {
          mountResults.push({
            ...base,
            action: mode === "both" ? "would-merge-and-push" : "would-pull",
            reason: mode === "both" ? `3-way merge then push to ${targetBranch} if edits remain` : "3-way merge pull",
          });
          continue;
        }

        // Step 1: Real Git 3-way merge pull first!
        const [pullRes] = pullMount(cwd, r.name, {
          fetchRemote: false,
          force,
          localOverride,
        });
        if (didPullChangeLocal(pullRes, r.lockedCommit)) changedLocal = true;
        if (pullRes.conflicts.length > 0) {
          hasConflicts = true;
          mountResults.push({
            ...base,
            finalState: "conflicted",
            action: "conflict",
            pull: pullRes,
            conflicts: [...pullRes.conflicts],
          });
          continue;
        }

        // Step 2: Re-check after clean 3-way merge. If local edits converged with upstream, we're done!
        const [postCheck] = checkMounts(cwd, {
          mountName: r.name,
          fetchRemote: false,
          localOverride,
        });

        if (mode === "both" && postCheck.state === "local-edits") {
          const postCommitMsg = commitMessage || buildDefaultCommitMessage(r.name, postCheck);
          const [pushRes] = pushMount(cwd, r.name, {
            branch: targetBranch,
            commitMessage: postCommitMsg,
            remote,
            forcePush,
            force,
            localOverride,
          });
          if (pushRes.committed || pushRes.remotePushed || pushRes.remoteUpToDate) {
            pushedUpstream = true;
          }
          mountResults.push({
            ...base,
            finalState: pushRes.pushedToTrackedRef ? "in-sync" : postCheck.state,
            action: "merged-and-pushed",
            pull: pullRes,
            push: pushRes,
          });
        } else {
          mountResults.push({
            ...base,
            finalState: postCheck.state,
            action: "pulled",
            pull: pullRes,
          });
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

  let verification = null;
  if (verify && !dryRun && changedLocal && !hasConflicts && !hasErrors) {
    verification = runVerificationCommand(cwd, verify);
  }

  let exitCode = 0;
  if (hasErrors) {
    exitCode = 1;
  } else if (hasConflicts) {
    exitCode = 2;
  } else if (verification && !verification.ok) {
    exitCode = 3;
  }

  return {
    ok: exitCode === 0,
    exitCode,
    mode,
    dryRun,
    changedLocal,
    pushedUpstream,
    hasConflicts,
    hasErrors,
    mounts: mountResults,
    verification,
  };
}
