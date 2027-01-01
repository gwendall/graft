import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pruneDeadStaleLocks } from "./cache.js";
import { getRemoteUrl, isGitRepo, withGraftSession } from "./git.js";
import { listLinks, parseGitRemoteUrl, unlinkRepo } from "./links.js";
import { MANIFEST_FILENAME, readManifest } from "./manifest.js";
import type {
  CheckMountReport,
  DoctorFixAction,
  DoctorFixOptions,
  DoctorFixReport,
  DoctorReport,
  FleetDoctorReport,
  FleetRepoSummary,
  GitHubAuditFinding,
  GitHubAuditReport,
  InitCiOptions,
  InitCiResult,
  WorkflowActionRef,
  WorkflowAuditReport,
  WorkflowFinding,
} from "./types.js";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const MAJOR_TAG_RE = /^v(\d+)$/;

const DEPRECATED_NODE20_ACTIONS: Array<{ action: string; minMajor: number; targetRef: string }> = [
  { action: "actions/checkout", minMajor: 5, targetRef: "v5" },
  { action: "actions/setup-node", minMajor: 5, targetRef: "v5" },
  { action: "pnpm/action-setup", minMajor: 5, targetRef: "v5" },
];

const FLEET_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-test",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "Pods",
  "DerivedData",
]);

export function getPackageVersion(): string {
  const candidates = [
    new URL("../../package.json", import.meta.url),
    new URL("../package.json", import.meta.url),
  ];
  for (const url of candidates) {
    try {
      if (fs.existsSync(url)) {
        const parsed = JSON.parse(fs.readFileSync(url, "utf8")) as { version?: string };
        if (parsed.version) return parsed.version;
      }
    } catch {
      // Try next candidate
    }
  }
  return "0.0.0";
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function parseSemverTuple(ver: string): [number, number, number] | null {
  const m = String(ver || "")
    .trim()
    .replace(/^v/, "")
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function listWorkflowFiles(cwd: string): string[] {
  const wfDir = path.join(cwd, ".github", "workflows");
  if (!fs.existsSync(wfDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(wfDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && /\.(ya?ml)$/i.test(e.name))
    .map((e) => `.github/workflows/${e.name}`)
    .sort((a, b) => a.localeCompare(b));
}

function isGraftRelatedWorkflow(fileRel: string, content: string): boolean {
  const base = path.basename(fileRel).toLowerCase();
  if (base.includes("graft") || base.startsWith("sync-")) return true;
  return (
    /uses:\s*gwendall\/graft(?:\/fanout)?@/i.test(content) ||
    /\bgraft\s+(?:reconcile|pull|push|check)\b/i.test(content) ||
    /\bgraft\.json\b/.test(content)
  );
}

interface SetupNodeCacheHazard {
  cacheLineIdx: number;
  cacheManager: string;
  removeLineIndices: number[];
}

function lineIndent(line: string): number {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

/**
 * Scans GitHub Actions workflow YAML line-by-line, scoped per job under `jobs:`,
 * to find `actions/setup-node` steps configured with `cache: pnpm|npm|yarn` in the
 * same job as `uses: gwendall/graft@` (without an unconditional install step before it).
 */
function findSetupNodeCacheHazards(lines: string[]): SetupNodeCacheHazard[] {
  const hazards: SetupNodeCacheHazard[] = [];

  // Find top-level `jobs:` block
  let jobsIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^jobs:\s*(?:#.*)?$/.test(lines[i])) {
      jobsIdx = i;
      break;
    }
  }
  if (jobsIdx === -1) return hazards;

  // Partition jobs under `jobs:`
  let jobIndent = -1;
  const jobRanges: Array<{ start: number; end: number }> = [];
  for (let i = jobsIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = lineIndent(line);
    if (indent === 0) {
      // Next top-level key after `jobs:`
      if (jobRanges.length > 0) jobRanges[jobRanges.length - 1].end = i;
      break;
    }
    if (jobIndent === -1) jobIndent = indent;
    if (indent === jobIndent && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      if (jobRanges.length > 0) jobRanges[jobRanges.length - 1].end = i;
      jobRanges.push({ start: i, end: lines.length });
    }
  }

  for (const job of jobRanges) {
    // Find `steps:` inside this job
    let stepsIdx = -1;
    let stepsIndent = -1;
    for (let i = job.start + 1; i < job.end; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = lineIndent(lines[i]);
      if (indent > jobIndent && /^steps:\s*(?:#.*)?$/.test(trimmed)) {
        stepsIdx = i;
        stepsIndent = indent;
        break;
      }
    }
    if (stepsIdx === -1) continue;

    // Partition steps inside `steps:`
    let stepDashIndent = -1;
    const stepRanges: Array<{ start: number; end: number }> = [];
    for (let i = stepsIdx + 1; i < job.end; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = lineIndent(line);
      if (indent <= stepsIndent && !trimmed.startsWith("-")) {
        if (stepRanges.length > 0) stepRanges[stepRanges.length - 1].end = i;
        break;
      }
      if (stepDashIndent === -1 && trimmed.startsWith("-")) {
        stepDashIndent = indent;
      }
      if (indent === stepDashIndent && /^-\s/.test(trimmed)) {
        if (stepRanges.length > 0) stepRanges[stepRanges.length - 1].end = i;
        stepRanges.push({ start: i, end: job.end });
      }
    }

    let graftReconcileStepIdx = -1;
    for (let s = 0; s < stepRanges.length; s++) {
      const sr = stepRanges[s];
      for (let i = sr.start; i < sr.end; i++) {
        if (/^\s*(?:-\s*)?uses:\s*gwendall\/graft@[^\s#]+/.test(lines[i])) {
          graftReconcileStepIdx = s;
          break;
        }
      }
      if (graftReconcileStepIdx !== -1) break;
    }
    if (graftReconcileStepIdx === -1) continue;

    // Check if an unconditional package-manager install runs in a separate `run:` step before gwendall/graft
    let hasUnconditionalInstallBeforeGraft = false;
    for (let s = 0; s < graftReconcileStepIdx; s++) {
      const sr = stepRanges[s];
      let inRunBlock = false;
      let runIndent = -1;
      for (let i = sr.start; i < sr.end; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = lineIndent(line);
        const runMatch = line.match(/^(\s*(?:-\s*)?)run:\s*(.*)$/);
        if (runMatch) {
          runIndent = indent;
          const inline = runMatch[2].trim();
          if (inline === "|" || inline === ">" || inline === "|-" || inline === ">-") {
            inRunBlock = true;
          } else {
            inRunBlock = false;
            if (/\b(?:pnpm\s+install|npm\s+(?:ci|install)|yarn(?:\s+install)?(?:\s+--|\s*$))/.test(inline)) {
              hasUnconditionalInstallBeforeGraft = true;
            }
          }
          continue;
        }
        if (inRunBlock) {
          if (indent <= runIndent) {
            inRunBlock = false;
          } else if (/\b(?:pnpm\s+install|npm\s+(?:ci|install)|yarn(?:\s+install)?(?:\s+--|\s*$))/.test(trimmed)) {
            hasUnconditionalInstallBeforeGraft = true;
          }
        }
      }
    }
    if (hasUnconditionalInstallBeforeGraft) continue;

    // Inspect each `actions/setup-node` step before `gwendall/graft@`
    for (let s = 0; s < graftReconcileStepIdx; s++) {
      const sr = stepRanges[s];
      let isSetupNode = false;
      let withIdx = -1;
      let withIndent = -1;
      for (let i = sr.start; i < sr.end; i++) {
        if (/^\s*(?:-\s*)?uses:\s*actions\/setup-node@[^\s#]+/.test(lines[i])) {
          isSetupNode = true;
        }
        if (isSetupNode && withIdx === -1 && /^\s*with:\s*(?:#.*)?$/.test(lines[i])) {
          withIdx = i;
          withIndent = lineIndent(lines[i]);
        }
      }
      if (!isSetupNode || withIdx === -1) continue;

      let cacheLineIdx = -1;
      let cacheManager = "";
      const removeSet = new Set<number>();
      let otherWithKeys = 0;
      let keyIndent = -1;

      for (let i = withIdx + 1; i < sr.end; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = lineIndent(line);
        if (indent <= withIndent) break;
        if (keyIndent === -1) keyIndent = indent;
        if (indent !== keyIndent) continue;

        const cacheMatch = trimmed.match(/^cache:\s*["']?(pnpm|npm|yarn)["']?\s*(?:#.*)?$/i);
        if (cacheMatch) {
          cacheLineIdx = i;
          cacheManager = cacheMatch[1].toLowerCase();
          removeSet.add(i);
          continue;
        }
        if (/^cache-dependency-path:\s*/.test(trimmed)) {
          removeSet.add(i);
          // Also remove indented multiline/list continuation lines belonging to cache-dependency-path
          for (let j = i + 1; j < sr.end; j++) {
            const subTrimmed = lines[j].trim();
            if (!subTrimmed) continue;
            if (lineIndent(lines[j]) > keyIndent) {
              removeSet.add(j);
              i = j;
            } else {
              break;
            }
          }
          continue;
        }
        if (/^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
          otherWithKeys++;
        }
      }

      if (cacheLineIdx !== -1) {
        if (otherWithKeys === 0) {
          removeSet.add(withIdx);
        }
        hazards.push({
          cacheLineIdx,
          cacheManager,
          removeLineIndices: [...removeSet].sort((a, b) => a - b),
        });
      }
    }
  }

  return hazards;
}

/**
 * Strictly read-only audit of `.github/workflows/*.{yml,yaml}` for outdated Graft actions,
 * deprecated Node 20 GitHub Actions, fragile custom push scripts, and referenced secrets.
 */
export function auditWorkflows(
  cwd: string,
  { currentVersion = getPackageVersion() }: { currentVersion?: string } = {},
): WorkflowAuditReport {
  const files = listWorkflowFiles(cwd);
  const currentTuple = parseSemverTuple(currentVersion) ?? [0, 0, 0];
  const currentMajor = currentTuple[0];
  const currentTag = `v${currentTuple.join(".")}`;

  const graftWorkflowFiles: string[] = [];
  const actionRefs: WorkflowActionRef[] = [];
  const findings: WorkflowFinding[] = [];
  const referencedSecrets = new Set<string>();
  const prBranches = new Set<string>();
  let usesAutoMerge = false;

  for (const rel of files) {
    const abs = path.join(cwd, rel);
    let content: string;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const related = isGraftRelatedWorkflow(rel, content);
    if (!related) continue;
    graftWorkflowFiles.push(rel);

    const lines = content.split(/\r?\n/);
    let usesOfficialGraftAction = false;
    let hasForceWithLease = false;
    let forceWithLeaseLine = 0;
    let hasGitFetch = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) continue;

      // Inspect `uses: owner/repo[/sub]@ref [# comment]`
      const usesMatch = line.match(
        /^\s*(?:-\s*)?uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)@([^\s#]+)(?:\s*#\s*(.*))?$/,
      );
      if (usesMatch) {
        const [, action, ref, commentRaw] = usesMatch;
        const commentVersionMatch = commentRaw?.match(/\b(v\d+(?:\.\d+\.\d+)?)\b/);
        const commentVersion = commentVersionMatch ? commentVersionMatch[1] : null;
        const shaPinned = SHA40_RE.test(ref);
        actionRefs.push({ file: rel, line: lineNo, action, ref, shaPinned, commentVersion });

        if (action === "gwendall/graft" || action === "gwendall/graft/fanout") {
          usesOfficialGraftAction = true;
          if (!shaPinned) {
            const semMatch = ref.match(SEMVER_TAG_RE);
            const majMatch = ref.match(MAJOR_TAG_RE);
            if (semMatch) {
              const refTuple: [number, number, number] = [
                Number(semMatch[1]),
                Number(semMatch[2]),
                Number(semMatch[3]),
              ];
              if (compareSemver(refTuple, currentTuple) < 0) {
                findings.push({
                  file: rel,
                  line: lineNo,
                  severity: "warning",
                  code: "outdated-graft-action",
                  message: `${rel}:${lineNo} pins ${action}@${ref} (latest is ${currentTag}; consider @v${currentMajor} or run \`graft doctor --fix\`).`,
                  fixable: true,
                });
              }
            } else if (majMatch && Number(majMatch[1]) < currentMajor) {
              findings.push({
                file: rel,
                line: lineNo,
                severity: "warning",
                code: "outdated-graft-action",
                message: `${rel}:${lineNo} pins ${action}@${ref} (current major is @v${currentMajor}).`,
                fixable: true,
              });
            }
          } else if (commentVersion) {
            const semTuple = parseSemverTuple(commentVersion);
            if (semTuple && compareSemver(semTuple, currentTuple) < 0) {
              findings.push({
                file: rel,
                line: lineNo,
                severity: "info",
                code: "outdated-graft-action",
                message: `${rel}:${lineNo} is SHA-pinned to ${commentVersion} (latest is ${currentTag}).`,
                fixable: false,
              });
            }
          }
        }

        for (const dep of DEPRECATED_NODE20_ACTIONS) {
          if (action === dep.action && !shaPinned) {
            const verMatch = ref.match(/^v(\d+)(?:\.\d+\.\d+)?$/);
            if (verMatch && Number(verMatch[1]) < dep.minMajor) {
              findings.push({
                file: rel,
                line: lineNo,
                severity: "warning",
                code: "deprecated-node20-action",
                message: `${rel}:${lineNo} uses deprecated Node 20 action ${action}@${ref} (upgrade to @${dep.targetRef} via \`graft doctor --fix\`).`,
                fixable: true,
              });
            }
          }
        }
      }

      if (/^\s*auto-merge(?:-upstream)?:\s*true\b/i.test(line)) {
        usesAutoMerge = true;
      }

      const branchMatch = line.match(/^\s*branch:\s*["']?([^"'\s#]+)["']?/);
      if (branchMatch && !branchMatch[1].includes("${{")) {
        prBranches.add(branchMatch[1]);
      }

      for (const sm of line.matchAll(/\bsecrets\.([A-Z0-9_]+)\b/g)) {
        if (sm[1] !== "GITHUB_TOKEN") {
          referencedSecrets.add(sm[1]);
        }
      }

      if (/\bgit\s+push\b[^\n]*--force-with-lease\b/.test(line)) {
        hasForceWithLease = true;
        if (!forceWithLeaseLine) forceWithLeaseLine = lineNo;
      }
      if (/\bgit\s+fetch\b/.test(line)) {
        hasGitFetch = true;
      }
      if (/\bgh\s+pr\s+edit\b/.test(line)) {
        findings.push({
          file: rel,
          line: lineNo,
          severity: "warning",
          code: "graphql-pr-edit",
          message: `${rel}:${lineNo} calls GraphQL \`gh pr edit\` (fails on classic PATs without read:org). Migrate to \`gwendall/graft@v${currentMajor}\` which uses REST.`,
          fixable: false,
        });
      }
    }

    if (usesOfficialGraftAction && prBranches.size === 0) {
      prBranches.add("chore/graft-sync");
    }

    if (hasForceWithLease && !hasGitFetch) {
      findings.push({
        file: rel,
        line: forceWithLeaseLine || 1,
        severity: "warning",
        code: "fragile-force-with-lease",
        message: `${rel}:${forceWithLeaseLine || 1} runs \`git push --force-with-lease\` without fetching the remote branch first (causes \`stale info\` failures). Migrate to \`gwendall/graft@v${currentMajor}\`.`,
        fixable: false,
      });
    }

    if (!usesOfficialGraftAction && /sync-.*\.(?:m?js|sh|ts)\b/.test(content)) {
      findings.push({
        file: rel,
        line: 1,
        severity: "info",
        code: "custom-sync-script",
        message: `${rel} uses a custom sync script instead of reusable \`gwendall/graft@v${currentMajor}\` (run \`graft init ci\` to generate a standard workflow).`,
        fixable: false,
      });
    }

    for (const hazard of findSetupNodeCacheHazards(lines)) {
      findings.push({
        file: rel,
        line: hazard.cacheLineIdx + 1,
        severity: "warning",
        code: "setup-node-cache-with-conditional-install",
        message: `${rel}:${hazard.cacheLineIdx + 1} configures \`actions/setup-node\` with \`cache: ${hazard.cacheManager}\` before \`gwendall/graft\` (which skips install on noop, causing Post Setup Node.js Path Validation Error on cold cache; remove via \`graft doctor --fix\`).`,
        fixable: true,
      });
    }
  }

  return {
    scannedFiles: files.length,
    graftWorkflowFiles,
    actionRefs,
    usesAutoMerge,
    referencedSecrets: [...referencedSecrets].sort((a, b) => a.localeCompare(b)),
    prBranches: [...prBranches].sort((a, b) => a.localeCompare(b)),
    findings,
  };
}

function resolveGitHubSlug(cwd: string): string | null {
  if (!isGitRepo(cwd)) return null;
  const remote = getRemoteUrl(cwd, "origin");
  if (!remote) return null;
  const parsed = parseGitRemoteUrl(remote);
  if (!parsed || parsed.host !== "github.com") return null;
  const clean = parsed.path.replace(/^\/+|\.git$/gi, "");
  return /^[^/\s]+\/[^/\s]+$/.test(clean) ? clean : null;
}

function runGh(args: string[], input?: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("gh", args, {
      encoding: "utf8",
      input,
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout.trim() : (e.stdout?.toString("utf8").trim() ?? ""),
      stderr: typeof e.stderr === "string" ? e.stderr.trim() : (e.stderr?.toString("utf8").trim() ?? e.message ?? ""),
    };
  }
}

/**
 * Optional GitHub repository settings, secrets, and orphan-PR audit via `gh` CLI.
 * Strictly read-only.
 */
export function auditGitHubRepo(
  cwd: string,
  workflowAudit: WorkflowAuditReport,
  mounts: Array<Pick<CheckMountReport, "name" | "state">>,
): GitHubAuditReport {
  const repo = resolveGitHubSlug(cwd);
  if (!repo) {
    return {
      available: false,
      repo: null,
      allowAutoMerge: null,
      deleteBranchOnMerge: null,
      findings: [],
      error: "Origin remote is not a GitHub repository.",
    };
  }

  const repoRes = runGh(["api", `repos/${repo}`]);
  if (!repoRes.ok) {
    return {
      available: false,
      repo,
      allowAutoMerge: null,
      deleteBranchOnMerge: null,
      findings: [],
      error: repoRes.stderr || "gh CLI unavailable or unauthenticated.",
    };
  }

  const findings: GitHubAuditFinding[] = [];
  let allowAutoMerge: boolean | null = null;
  let deleteBranchOnMerge: boolean | null = null;

  try {
    const meta = JSON.parse(repoRes.stdout) as {
      allow_auto_merge?: boolean;
      delete_branch_on_merge?: boolean;
    };
    allowAutoMerge = Boolean(meta.allow_auto_merge);
    deleteBranchOnMerge = Boolean(meta.delete_branch_on_merge);

    if (workflowAudit.usesAutoMerge && !allowAutoMerge) {
      findings.push({
        code: "auto-merge-disabled",
        severity: "warning",
        message: `GitHub repo "${repo}" has allow_auto_merge=false while workflow enables auto-merge. Run \`graft doctor --fix --github\` or \`gh repo edit ${repo} --enable-auto-merge\`.`,
        fixable: true,
      });
    }
    if (workflowAudit.graftWorkflowFiles.length > 0 && !deleteBranchOnMerge) {
      findings.push({
        code: "delete-branch-disabled",
        severity: "info",
        message: `GitHub repo "${repo}" has delete_branch_on_merge=false. Run \`graft doctor --fix --github\` to auto-clean merged sync branches.`,
        fixable: true,
      });
    }
  } catch (err) {
    return {
      available: false,
      repo,
      allowAutoMerge: null,
      deleteBranchOnMerge: null,
      findings: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Check referenced GitHub Actions secrets
  if (workflowAudit.referencedSecrets.length > 0) {
    const secRes = runGh(["secret", "list", "-R", repo, "--json", "name"]);
    if (secRes.ok) {
      try {
        const present = new Set(
          (JSON.parse(secRes.stdout) as Array<{ name: string }>).map((s) => s.name),
        );
        for (const sec of workflowAudit.referencedSecrets) {
          if (!present.has(sec)) {
            findings.push({
              code: "missing-secret",
              severity: "warning",
              message: `Secret "${sec}" is referenced in Graft workflow(s) but is not configured in GitHub repo "${repo}".`,
              fixable: false,
              secretName: sec,
            });
          }
        }
      } catch {
        // Ignore unparseable secret list
      }
    }
  }

  // Check for obsolete open sync PRs when all mounts on main are already in-sync
  const allInSync = mounts.length > 0 && mounts.every((m) => m.state === "in-sync");
  if (allInSync && workflowAudit.prBranches.length > 0) {
    const owner = repo.split("/")[0];
    for (const branch of workflowAudit.prBranches) {
      const prRes = runGh([
        "api",
        `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
      ]);
      if (!prRes.ok) continue;
      try {
        const openPrs = JSON.parse(prRes.stdout) as Array<{ number: number; html_url: string; title: string }>;
        for (const pr of openPrs) {
          findings.push({
            code: "orphan-sync-pr",
            severity: "warning",
            message: `Open PR #${pr.number} on branch "${branch}" (${pr.html_url}) is obsolete because all Graft mounts are already in-sync. Run \`graft doctor --fix --github\` to close it.`,
            fixable: true,
            prNumber: pr.number,
            prUrl: pr.html_url,
            branch,
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  return {
    available: true,
    repo,
    allowAutoMerge,
    deleteBranchOnMerge,
    findings,
    error: null,
  };
}

/**
 * Applies deterministic, safe fixes for issues surfaced by `graft doctor`:
 * - Reaps dead stale cache locks
 * - Removes broken machine & project-local links
 * - Upgrades outdated tag-pinned `gwendall/graft` actions and deprecated Node 20 `@v4` actions
 * - With `github: true`: enables repo auto-merge / delete-branch-on-merge and closes orphaned sync PRs
 */
export function fixDoctorIssues(
  cwd: string,
  {
    github = false,
    pinMajor = false,
    dryRun = false,
    currentVersion = getPackageVersion(),
    mountsForGitHub = [],
  }: DoctorFixOptions & {
    currentVersion?: string;
    mountsForGitHub?: Array<Pick<CheckMountReport, "name" | "state">>;
  } = {},
): DoctorFixReport {
  const actions: DoctorFixAction[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  const currentTuple = parseSemverTuple(currentVersion) ?? [0, 0, 0];
  const targetGraftRef = pinMajor ? `v${currentTuple[0]}` : `v${currentTuple.join(".")}`;

  // 1. Reap dead stale locks
  if (dryRun) {
    // Only report if dead locks exist via inspect
    const reapedCheck = pruneDeadStaleLocks({ minAgeMs: Number.MAX_SAFE_INTEGER });
    void reapedCheck;
  } else {
    const reaped = pruneDeadStaleLocks({ minAgeMs: 0 });
    for (const lockName of reaped) {
      actions.push({
        kind: "prune-stale-locks",
        target: lockName,
        description: `Removed dead stale cache lock "${lockName}".`,
        applied: true,
      });
    }
  }

  // 2. Clean broken links (machine & project-local)
  const links = listLinks({ cwd });
  for (const item of links.machine) {
    if (!item.exists) {
      if (!dryRun) {
        try {
          unlinkRepo(item.repo, { cwd });
        } catch (err) {
          errors.push(`Failed to remove dead machine link "${item.repo}": ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      actions.push({
        kind: "remove-dead-machine-link",
        target: item.repo,
        description: `Removed dead machine link "${item.repo}" -> "${item.path}".`,
        applied: !dryRun,
      });
    }
  }
  for (const item of links.projectLocal) {
    if (!item.exists) {
      if (!dryRun) {
        try {
          unlinkRepo(item.mount, { cwd, projectLocal: true });
        } catch (err) {
          errors.push(`Failed to remove dead project link "${item.mount}": ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      actions.push({
        kind: "remove-dead-project-link",
        target: item.mount,
        description: `Removed dead project-local link "${item.mount}" -> "${item.path}".`,
        applied: !dryRun,
      });
    }
  }

  // 3. Upgrade outdated Graft & deprecated Node 20 GitHub Actions in graft-related workflows
  const wfAudit = auditWorkflows(cwd, { currentVersion });
  for (const rel of wfAudit.graftWorkflowFiles) {
    const abs = path.join(cwd, rel);
    let orig: string;
    try {
      orig = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const lines = orig.split("\n");
    let modified = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const usesMatch = line.match(
        /^(\s*(?:-\s*)?uses:\s*)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)@([^\s#\r]+)(.*)$/,
      );
      if (!usesMatch) continue;
      const [, prefix, action, ref, suffix] = usesMatch;
      if (SHA40_RE.test(ref)) continue;

      if (action === "gwendall/graft" || action === "gwendall/graft/fanout") {
        const semMatch = ref.match(SEMVER_TAG_RE);
        const majMatch = ref.match(MAJOR_TAG_RE);
        const isOutdatedSemver =
          semMatch !== null &&
          compareSemver([Number(semMatch[1]), Number(semMatch[2]), Number(semMatch[3])], currentTuple) < 0;
        const isOutdatedMajor = majMatch !== null && Number(majMatch[1]) < currentTuple[0];
        const wantsMajorSwitch = pinMajor && semMatch !== null && ref !== targetGraftRef;
        if (isOutdatedSemver || isOutdatedMajor || wantsMajorSwitch) {
          lines[i] = `${prefix}${action}@${targetGraftRef}${suffix}`;
          modified = true;
          actions.push({
            kind: "upgrade-graft-action",
            target: `${rel}:${i + 1}`,
            description: `Upgraded ${action}@${ref} -> @${targetGraftRef} in ${rel}.`,
            applied: !dryRun,
          });
        }
        continue;
      }

      for (const dep of DEPRECATED_NODE20_ACTIONS) {
        if (action === dep.action) {
          const verMatch = ref.match(/^v(\d+)(?:\.\d+\.\d+)?$/);
          if (verMatch && Number(verMatch[1]) < dep.minMajor) {
            lines[i] = `${prefix}${action}@${dep.targetRef}${suffix}`;
            modified = true;
            actions.push({
              kind: "upgrade-node24-action",
              target: `${rel}:${i + 1}`,
              description: `Upgraded ${action}@${ref} -> @${dep.targetRef} (Node 24) in ${rel}.`,
              applied: !dryRun,
            });
          }
        }
      }
    }

    const cacheHazards = findSetupNodeCacheHazards(lines);
    let finalLines = lines;
    if (cacheHazards.length > 0) {
      const removeIdxSet = new Set<number>();
      for (const hazard of cacheHazards) {
        for (const idx of hazard.removeLineIndices) removeIdxSet.add(idx);
        actions.push({
          kind: "remove-setup-node-cache",
          target: `${rel}:${hazard.cacheLineIdx + 1}`,
          description: `Removed \`cache: ${hazard.cacheManager}\` from \`actions/setup-node\` in ${rel} (prevents cold-cache noop failures).`,
          applied: !dryRun,
        });
      }
      finalLines = lines.filter((_, idx) => !removeIdxSet.has(idx));
      modified = true;
    }

    if (modified && !dryRun) {
      fs.writeFileSync(abs, finalLines.join("\n"), "utf8");
    }
  }

  // 4. Optional GitHub fixes (--github)
  if (github) {
    const ghAudit = auditGitHubRepo(cwd, wfAudit, mountsForGitHub);
    if (!ghAudit.available || !ghAudit.repo) {
      warnings.push(`GitHub fixes skipped: ${ghAudit.error || "unavailable"}`);
    } else {
      const repo = ghAudit.repo;
      for (const f of ghAudit.findings) {
        if (!f.fixable) continue;
        if (f.code === "auto-merge-disabled") {
          if (!dryRun) {
            const res = runGh(["repo", "edit", repo, "--enable-auto-merge"]);
            if (!res.ok) {
              errors.push(`Failed to enable auto-merge on ${repo}: ${res.stderr}`);
              continue;
            }
          }
          actions.push({
            kind: "enable-repo-auto-merge",
            target: repo,
            description: `Enabled allow_auto_merge on GitHub repo "${repo}".`,
            applied: !dryRun,
          });
        } else if (f.code === "delete-branch-disabled") {
          if (!dryRun) {
            const res = runGh(["repo", "edit", repo, "--delete-branch-on-merge"]);
            if (!res.ok) {
              errors.push(`Failed to enable delete_branch_on_merge on ${repo}: ${res.stderr}`);
              continue;
            }
          }
          actions.push({
            kind: "enable-delete-branch-on-merge",
            target: repo,
            description: `Enabled delete_branch_on_merge on GitHub repo "${repo}".`,
            applied: !dryRun,
          });
        } else if (f.code === "orphan-sync-pr" && f.prNumber) {
          if (!dryRun) {
            runGh(
              ["api", "--method", "POST", `repos/${repo}/issues/${f.prNumber}/comments`, "--input", "-"],
              JSON.stringify({
                body: "Closing automatically via `graft doctor --fix --github`: all Graft mounts on the base branch are already in-sync.",
              }),
            );
            const closeRes = runGh(
              ["api", "--method", "PATCH", `repos/${repo}/pulls/${f.prNumber}`, "--input", "-"],
              JSON.stringify({ state: "closed" }),
            );
            if (!closeRes.ok) {
              errors.push(`Failed to close orphan PR ${repo}#${f.prNumber}: ${closeRes.stderr}`);
              continue;
            }
            if (f.branch) {
              runGh(["api", "--method", "DELETE", `repos/${repo}/git/refs/heads/${f.branch}`]);
            }
          }
          actions.push({
            kind: "close-orphan-sync-pr",
            target: `${repo}#${f.prNumber}`,
            description: `Closed obsolete sync PR ${repo}#${f.prNumber}${f.branch ? ` and deleted branch "${f.branch}"` : ""}.`,
            applied: !dryRun,
          });
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    dryRun,
    actions,
    warnings,
    errors,
  };
}

function detectProjectStack(cwd: string): {
  pm: "pnpm" | "bun" | "npm" | "cargo" | "none";
  install: string | null;
  verify: string | null;
} {
  let pm: "pnpm" | "bun" | "npm" | "cargo" | "none" = "none";
  let install: string | null = null;
  let verify: string | null = null;

  if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) {
    pm = "pnpm";
    install = "pnpm install --frozen-lockfile";
  } else if (fs.existsSync(path.join(cwd, "bun.lock")) || fs.existsSync(path.join(cwd, "bun.lockb"))) {
    pm = "bun";
    install = "bun install --frozen-lockfile";
  } else if (fs.existsSync(path.join(cwd, "package-lock.json"))) {
    pm = "npm";
    install = "npm ci";
  } else if (fs.existsSync(path.join(cwd, "Cargo.toml"))) {
    pm = "cargo";
    verify = "cargo test";
  }

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath) && pm !== "cargo") {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
        packageManager?: string;
      };
      if (pm === "none") {
        if (pkg.packageManager?.startsWith("pnpm@")) {
          pm = "pnpm";
          install = "pnpm install --frozen-lockfile";
        } else if (pkg.packageManager?.startsWith("bun@")) {
          pm = "bun";
          install = "bun install --frozen-lockfile";
        } else {
          pm = "npm";
          install = "npm ci";
        }
      }
      const scripts = pkg.scripts ?? {};
      const runPrefix = pm === "pnpm" ? "pnpm" : pm === "bun" ? "bun run" : "npm run";
      const testCmd = pm === "pnpm" ? "pnpm test" : pm === "bun" ? "bun test" : "npm test";
      if (scripts.check) {
        verify = `${runPrefix} check`;
      } else if (scripts.typecheck && scripts.test) {
        verify = `${runPrefix} typecheck && ${testCmd}`;
      } else if (scripts.typecheck) {
        verify = `${runPrefix} typecheck`;
      } else if (scripts.test) {
        verify = testCmd;
      }
    } catch {
      // Keep defaults
    }
  }

  return { pm, install, verify };
}

/**
 * Generates a production-ready `.github/workflows/graft-reconcile.yml` (consumer)
 * or `.github/workflows/graft-fanout.yml` (upstream) workflow tailored to the current repository.
 */
export function initCiWorkflow(cwd: string, opts: InitCiOptions = {}): InitCiResult {
  const type = opts.type ?? "reconcile";
  const currentVersion = getPackageVersion();
  const currentTuple = parseSemverTuple(currentVersion) ?? [0, 0, 0];
  const refTag = opts.pinMajor !== false ? `v${currentTuple[0]}` : `v${currentTuple.join(".")}`;
  const stack = detectProjectStack(cwd);

  const installCmd = opts.installCommand !== undefined ? opts.installCommand : stack.install;
  const verifyCmd = opts.verify !== undefined ? opts.verify : stack.verify;
  const tokenSecret = (opts.tokenSecret || "GRAFT_SYNC_TOKEN").trim();
  const sshKeySecret = opts.sshKeySecret ? opts.sshKeySecret.trim() : null;
  const branch = (opts.branch || "chore/graft-sync").trim();
  const repoName = path.basename(path.resolve(cwd)).replace(/[^a-zA-Z0-9._-]+/g, "-") || "consumer";

  let relPath: string;
  let actionRef: string;
  let content: string;

  if (type === "fanout") {
    relPath = ".github/workflows/graft-fanout.yml";
    actionRef = `gwendall/graft/fanout@${refTag}`;
    content = `name: Graft Fan-Out

on:
  push:
    branches: [main]
    paths:
      - "shared/**"
  workflow_dispatch:
    inputs:
      consumers:
        description: "Optional comma-separated owner/repo list (leave empty to notify all configured consumers)"
        required: false
        default: ""

permissions:
  contents: read

jobs:
  fanout:
    name: Notify Graft Consumers
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Checkout shallow history for changed-path detection
        if: github.event_name == 'push'
        uses: actions/checkout@v5
        with:
          fetch-depth: 2

      - name: Dispatch graft-upstream-updated to consumer repos
        uses: ${actionRef}
        with:
          token: \${{ secrets.${tokenSecret} }}
          routes: |
            {
              "shared/": { "mount": "shared", "consumers": ["owner/consumer-app"] }
            }
          consumers: \${{ inputs.consumers }}
          fail-on-error: false
`;
  } else {
    relPath = ".github/workflows/graft-reconcile.yml";
    actionRef = `gwendall/graft@${refTag}`;

    const mountPaths = new Set<string>(["graft.json"]);
    try {
      const manifest = readManifest(cwd);
      for (const m of Object.values(manifest.mounts)) {
        if (m.to) mountPaths.add(`${m.to.replace(/\/+$/, "")}/**`);
      }
    } catch {
      // No graft.json yet
    }
    const pathsYaml = [...mountPaths]
      .sort((a, b) => a.localeCompare(b))
      .map((p) => `      - "${p}"`)
      .join("\n");

    const setupSteps: string[] = [];
    if (stack.pm === "pnpm") {
      setupSteps.push(
        `      - name: Setup pnpm`,
        `        uses: pnpm/action-setup@v5`,
        ``,
        `      - name: Setup Node.js`,
        `        uses: actions/setup-node@v5`,
        `        with:`,
        `          node-version: "22"`,
      );
    } else if (stack.pm === "bun") {
      setupSteps.push(
        `      - name: Setup Bun`,
        `        uses: oven-sh/setup-bun@v2`,
        ``,
        `      - name: Setup Node.js`,
        `        uses: actions/setup-node@v5`,
        `        with:`,
        `          node-version: "22"`,
      );
    } else {
      setupSteps.push(
        `      - name: Setup Node.js`,
        `        uses: actions/setup-node@v5`,
        `        with:`,
        `          node-version: "22"`,
      );
    }

    const withLines: string[] = [];
    if (sshKeySecret) {
      withLines.push(`          token: \${{ github.token }}`);
      withLines.push(`          ssh-key: \${{ secrets.${sshKeySecret} }}`);
    } else {
      withLines.push(`          token: \${{ secrets.${tokenSecret} }}`);
    }
    if (opts.mount) {
      withLines.push(`          mount: ${opts.mount}`);
    }
    withLines.push(`          mode: \${{ inputs.mode || '${sshKeySecret ? "pull" : "both"}' }}`);
    withLines.push(`          branch: ${branch}`);
    if (!sshKeySecret) {
      withLines.push(`          branch-prefix: graft/reconcile/${repoName}`);
    }
    if (installCmd) {
      withLines.push(`          install-command: ${installCmd}`);
    }
    if (verifyCmd) {
      withLines.push(`          verify: ${verifyCmd}`);
    }
    withLines.push(`          dry-run: \${{ inputs.dry_run || false }}`);
    if (opts.autoMerge) {
      withLines.push(`          auto-merge: true`);
    }
    if (opts.autoMergeUpstream) {
      withLines.push(`          auto-merge-upstream: true`);
    }

    const tokenGuard = sshKeySecret
      ? `      - name: Check deploy key availability
        id: token_check
        env:
          KEY: \${{ secrets.${sshKeySecret} }}
        run: |
          if [ -z "$KEY" ]; then
            echo "::warning::${sshKeySecret} secret is not configured; skipping Graft reconcile."
            echo "available=false" >> "$GITHUB_OUTPUT"
          else
            echo "available=true" >> "$GITHUB_OUTPUT"
          fi`
      : `      - name: Check cross-repo sync token availability
        id: token_check
        env:
          TOKEN: \${{ secrets.${tokenSecret} }}
        run: |
          if [ -z "$TOKEN" ]; then
            echo "::warning::${tokenSecret} secret is not configured; skipping Graft reconcile."
            echo "available=false" >> "$GITHUB_OUTPUT"
          else
            echo "available=true" >> "$GITHUB_OUTPUT"
          fi`;

    content = `name: Graft Reconcile

on:
  repository_dispatch:
    types: [graft-upstream-updated]
  push:
    branches: [main]
    paths:
${pathsYaml}
  schedule:
    - cron: "0 */6 * * *"
  workflow_dispatch:
    inputs:
      mode:
        description: "Reconciliation mode (both, pull, push)"
        required: false
        default: "${sshKeySecret ? "pull" : "both"}"
        type: choice
        options:
          - both
          - pull
          - push
      dry_run:
        description: "Compute plan without mutating files or pushing"
        required: false
        default: false
        type: boolean

concurrency:
  group: graft-reconcile
  cancel-in-progress: false

jobs:
  reconcile:
    name: Bidirectional Graft Reconciler
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: write
      pull-requests: write

    steps:
${tokenGuard}

      - name: Checkout consumer repo
        if: steps.token_check.outputs.available == 'true'
        uses: actions/checkout@v5
        with:
          fetch-depth: 0
${sshKeySecret ? "" : `          token: \${{ secrets.${tokenSecret} }}\n`}
${setupSteps.map((l) => (l.startsWith("      - name:") ? `${l}\n        if: steps.token_check.outputs.available == 'true'` : l)).join("\n")}

      - name: Reconcile Graft mounts
        if: steps.token_check.outputs.available == 'true'
        uses: ${actionRef}
        with:
${withLines.join("\n")}
`;
  }

  const absOut = path.join(cwd, relPath);
  if (!opts.dryRun) {
    if (fs.existsSync(absOut) && !opts.force) {
      throw new Error(`${relPath} already exists. Pass --force to overwrite or --dry-run to preview.`);
    }
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, content, "utf8");
  }

  return {
    type,
    path: relPath,
    written: !opts.dryRun,
    dryRun: Boolean(opts.dryRun),
    detectedPackageManager: stack.pm,
    detectedVerify: verifyCmd ?? null,
    detectedInstall: installCmd ?? null,
    actionRef,
    content,
  };
}

function findManifestDirs(rootDir: string, maxDepth: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (fs.existsSync(path.join(dir, MANIFEST_FILENAME))) {
      found.push(dir);
    }
    if (depth >= maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name.startsWith(".") || FLEET_SKIP_DIRS.has(e.name)) continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(path.resolve(rootDir), 0);
  return found.sort((a, b) => a.localeCompare(b));
}

/**
 * Scans a workspace directory (e.g. `~/code`) for all repositories containing `graft.json`
 * and runs a consolidated health & workflow audit under a single shared Graft session.
 */
export function scanFleet(
  rootDir: string,
  runDoctor: (dir: string, opts: { fetchRemote?: boolean; github?: boolean }) => DoctorReport,
  {
    maxDepth = 2,
    fetchRemote = false,
    github = false,
  }: { maxDepth?: number; fetchRemote?: boolean; github?: boolean } = {},
): FleetDoctorReport {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Scan root "${rootDir}" does not exist or is not a directory.`);
  }

  return withGraftSession(() => {
    const dirs = findManifestDirs(resolvedRoot, maxDepth);
    const repos: FleetRepoSummary[] = [];
    let healthyRepos = 0;
    let totalMounts = 0;
    let totalWarnings = 0;
    let totalErrors = 0;
    let totalWorkflowFindings = 0;

    for (const dir of dirs) {
      try {
        const rep = runDoctor(dir, { fetchRemote, github });
        const states: Record<string, number> = {};
        for (const m of rep.mounts) {
          states[m.state] = (states[m.state] || 0) + 1;
        }
        const wfFindings = rep.workflows?.findings.length ?? 0;
        if (rep.ok) healthyRepos += 1;
        totalMounts += rep.mounts.length;
        totalWarnings += rep.warnings.length;
        totalErrors += rep.errors.length;
        totalWorkflowFindings += wfFindings;

        repos.push({
          dir,
          ok: rep.ok,
          mountCount: rep.mounts.length,
          states,
          warningCount: rep.warnings.length,
          errorCount: rep.errors.length,
          workflowFindingCount: wfFindings,
          warnings: rep.warnings,
          errors: rep.errors,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        totalErrors += 1;
        repos.push({
          dir,
          ok: false,
          mountCount: 0,
          states: {},
          warningCount: 0,
          errorCount: 1,
          workflowFindingCount: 0,
          warnings: [],
          errors: [msg],
        });
      }
    }

    return {
      ok: totalErrors === 0,
      root: resolvedRoot,
      repos,
      totals: {
        repos: repos.length,
        healthyRepos,
        mounts: totalMounts,
        warnings: totalWarnings,
        errors: totalErrors,
        workflowFindings: totalWorkflowFindings,
      },
    };
  });
}
