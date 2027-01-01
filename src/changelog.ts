import { isGitRepo, resolveRefCommit, runGit } from "./git.js";
import { normalizePosixRel } from "./files.js";
import type {
  ExportDiffSummary,
  PeerDependencyCheckResult,
  ReconcileMountResult,
  ReconcileReport,
  UpstreamCommitSummary,
} from "./types.js";

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Queries upstream Git commit history between `fromCommit` and `toCommit` scoped to `mountFrom`.
 * Best-effort: gracefully returns `[]` on shallow clones, non-Git dirs, or identical commits.
 */
export function getUpstreamChangelog(
  repoDir: string,
  fromCommit: string | null | undefined,
  toCommit: string | null | undefined,
  mountFrom: string,
  maxCommits = 30,
): UpstreamCommitSummary[] {
  if (!repoDir || !fromCommit || !toCommit || fromCommit === toCommit) return [];
  if (!SHA_RE.test(fromCommit) || !SHA_RE.test(toCommit)) return [];
  if (!isGitRepo(repoDir)) return [];
  // Pure local Git read (zero network traffic, never triggers --unshallow on partial/shallow clones)
  if (!resolveRefCommit(repoDir, fromCommit) || !resolveRefCommit(repoDir, toCommit)) return [];

  const cleanFrom = normalizePosixRel(mountFrom);
  const args = [
    "log",
    "--no-merges",
    `--max-count=${Math.max(1, Math.min(100, maxCommits))}`,
    "--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s",
    `${fromCommit}..${toCommit}`,
  ];
  if (cleanFrom && cleanFrom !== ".") {
    args.push("--", cleanFrom);
  }

  const out = runGit(args, repoDir, { allowFailure: true });
  if (!out) return [];

  const commits: UpstreamCommitSummary[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\x1f");
    if (parts.length < 5) continue;
    const [sha, shortSha, date, author, ...subjectRest] = parts;
    commits.push({
      sha: sha.trim(),
      shortSha: shortSha.trim(),
      date: date.trim(),
      author: author.trim(),
      subject: subjectRest.join(" ").trim(),
    });
  }
  return commits;
}

function stripJsComments(code: string): string {
  // Remove block comments and single-line comments while preserving newlines (lightweight, zero-dep)
  return code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, "$1");
}

/**
 * Extracts top-level exported symbol names from a JS/TS source file.
 */
export function extractExportedSymbols(sourceText: string, relPath: string): string[] {
  if (!JS_TS_EXT_RE.test(relPath)) return [];
  const cleaned = stripJsComments(sourceText);
  const symbols = new Set<string>();

  // export [declare] [default] [async] (function|const|let|var|class|interface|type|enum) Name
  const declRe =
    /(?:^|[\r\n])\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const m of cleaned.matchAll(declRe)) {
    if (m[1]) symbols.add(m[1]);
  }

  // export [type] { A, B as C, type D as E } [from "..."]
  const braceRe = /(?:^|[\r\n])\s*export\s+(?:type\s+)?\{([^}]+)\}/g;
  for (const m of cleaned.matchAll(braceRe)) {
    const inner = m[1];
    if (!inner) continue;
    for (const rawItem of inner.split(",")) {
      const item = rawItem.trim().replace(/^type\s+/, "");
      if (!item) continue;
      const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (asMatch) {
        if (asMatch[2] !== "default") symbols.add(asMatch[2]);
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item) && item !== "default") {
        symbols.add(item);
      }
    }
  }

  return [...symbols].sort();
}

/**
 * Computes added and removed exported symbols across changed/added/removed files in a mount.
 */
export function diffExportedSymbols(
  files: Array<{ rel: string; beforeText: string | null; afterText: string | null }>,
): ExportDiffSummary {
  const beforeAll = new Set<string>();
  const afterAll = new Set<string>();

  for (const item of files) {
    if (!JS_TS_EXT_RE.test(item.rel)) continue;
    if (item.beforeText !== null) {
      for (const sym of extractExportedSymbols(item.beforeText, item.rel)) {
        beforeAll.add(sym);
      }
    }
    if (item.afterText !== null) {
      for (const sym of extractExportedSymbols(item.afterText, item.rel)) {
        afterAll.add(sym);
      }
    }
  }

  const added = [...afterAll].filter((s) => !beforeAll.has(s)).sort();
  const removed = [...beforeAll].filter((s) => !afterAll.has(s)).sort();
  return { added, removed };
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9@._/:^+~=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function formatPeerDepInstallHint(issues: PeerDependencyCheckResult[]): string | null {
  const missingOrBad = issues.filter((d) => d.status !== "ok");
  if (missingOrBad.length === 0) return null;
  const specs = missingOrBad.map((d) => quoteShellArg(`${d.name}@${d.required}`)).join(" ");
  return `pnpm add ${specs}`;
}

function isUnchangedMount(m: ReconcileMountResult): boolean {
  return (
    m.action === "noop" &&
    m.initialState === "in-sync" &&
    m.finalState === "in-sync" &&
    m.conflicts.length === 0 &&
    !m.reason &&
    !m.error &&
    (m.changelog?.length ?? 0) === 0 &&
    (m.exportDiff?.added.length ?? 0) === 0 &&
    (m.exportDiff?.removed.length ?? 0) === 0 &&
    !(m.peerDependencies?.some((d) => d.status !== "ok") ?? false) &&
    !m.nativeRebuild &&
    !m.sourceNotes
  );
}

function formatMountChangeSummary(m: ReconcileMountResult): string[] {
  const stats: string[] = [];
  if (m.pull) {
    if (m.pull.updated.length > 0) stats.push(`${m.pull.updated.length} updated`);
    if (m.pull.merged.length > 0) stats.push(`${m.pull.merged.length} merged`);
    if (m.pull.removed.length > 0) stats.push(`${m.pull.removed.length} removed`);
  }
  if (m.push) {
    const pushedCount = m.push.pushed.length + m.push.added.length;
    if (pushedCount > 0) stats.push(`${pushedCount} pushed`);
    if (m.push.deleted.length > 0) stats.push(`${m.push.deleted.length} deleted upstream`);
  }
  return stats;
}

/**
 * Generates a deterministic, rich GitHub Flavored Markdown PR title and body
 * for `graft reconcile` (upstream changelog, public export diff, peerDependencies,
 * native rebuild notices, conflicts, and verification output).
 */
export function formatReconcilePrMarkdown(report: ReconcileReport): { title: string; body: string } {
  let title = "chore(graft): sync grafted sources";
  if (report.exitCode === 2) {
    title = "chore(graft): [CONFLICT] sync grafted sources";
  } else if (report.exitCode === 3) {
    title = "chore(graft): [VERIFY FAILED] sync grafted sources";
  } else if (report.hasPeerDependencyIssues) {
    title = "chore(graft): [DEPS REQUIRED] sync grafted sources";
  } else if (report.requiresNativeRebuild) {
    title = "chore(graft): [NATIVE REBUILD] sync grafted sources";
  }

  const lines: string[] = ["Automated reconciliation via `graft reconcile`.", ""];

  const activeMounts: ReconcileMountResult[] = [];
  const unchangedMounts: ReconcileMountResult[] = [];
  for (const m of report.mounts) {
    if (isUnchangedMount(m)) unchangedMounts.push(m);
    else activeMounts.push(m);
  }

  if (activeMounts.length === 0 && unchangedMounts.length > 0) {
    lines.push(
      `All ${unchangedMounts.length} mount${unchangedMounts.length === 1 ? "" : "s"} already \`in-sync\`.`,
    );
  } else {
    for (const m of activeMounts) {
      const prevShort = m.pull?.previousCommit ? m.pull.previousCommit.slice(0, 7) : null;
      const nextShort = m.pull?.commit ? m.pull.commit.slice(0, 7) : null;
      const details: string[] = [];
      if (prevShort && nextShort && prevShort !== nextShort) {
        details.push(`\`${prevShort}..${nextShort}\``);
      }
      details.push(...formatMountChangeSummary(m));
      const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
      lines.push(`- **${m.name}**: \`${m.initialState}\` -> \`${m.action}\` (final: \`${m.finalState}\`)${suffix}`);
      if (m.conflicts.length > 0) {
        lines.push(`  - Conflicts: ${m.conflicts.map((c) => `\`${c}\``).join(", ")}`);
      }
      if (m.error) {
        lines.push(`  - Error: ${m.error}`);
      }
      if (m.reason) {
        lines.push(`  - Note: ${m.reason}`);
      }
    }

    if (unchangedMounts.length > 0) {
      const label =
        unchangedMounts.length === 1
          ? "1 unchanged mount (already in-sync)"
          : `${unchangedMounts.length} unchanged mounts (already in-sync)`;
      lines.push("", "<details>", `<summary>${label}</summary>`, "");
      for (const m of unchangedMounts) {
        lines.push(`- \`${m.name}\``);
      }
      lines.push("</details>");
    }
  }

  // Upstream changelogs
  const mountsWithChangelog = report.mounts.filter((m) => (m.changelog?.length ?? 0) > 0);
  if (mountsWithChangelog.length > 0) {
    lines.push("", "### Upstream Changelog");
    for (const m of mountsWithChangelog) {
      lines.push("", `**${m.name}** (\`${m.repo}:${m.from}\`):`);
      for (const c of m.changelog ?? []) {
        lines.push(`- \`${c.shortSha}\` ${c.subject}`);
      }
    }
  }

  // Public export diffs
  const mountsWithExports = report.mounts.filter(
    (m) => (m.exportDiff?.added.length ?? 0) > 0 || (m.exportDiff?.removed.length ?? 0) > 0,
  );
  if (mountsWithExports.length > 0) {
    lines.push("", "### Public API / Exports Changed");
    for (const m of mountsWithExports) {
      const added = m.exportDiff?.added ?? [];
      const removed = m.exportDiff?.removed ?? [];
      const parts: string[] = [];
      if (added.length > 0) parts.push(`+${added.length} added`);
      if (removed.length > 0) parts.push(`-${removed.length} removed`);
      lines.push(`- **${m.name}** (${parts.join(", ")}):`);
      if (added.length > 0) {
        const preview = added.slice(0, 20).map((s) => `\`${s}\``).join(", ");
        lines.push(`  - Added: ${preview}${added.length > 20 ? ` (+${added.length - 20} more)` : ""}`);
      }
      if (removed.length > 0) {
        const preview = removed.slice(0, 20).map((s) => `\`${s}\``).join(", ");
        lines.push(`  - Removed: ${preview}${removed.length > 20 ? ` (+${removed.length - 20} more)` : ""}`);
      }
    }
  }

  // Peer dependencies & native rebuild notices (actionable items only)
  const depMounts = report.mounts.filter(
    (m) => (m.peerDependencies?.some((d) => d.status !== "ok") ?? false) || Boolean(m.nativeRebuild),
  );
  if (depMounts.length > 0) {
    lines.push("", "### Dependencies & Consumer Action Required");
    for (const m of depMounts) {
      const issues = (m.peerDependencies ?? []).filter((d) => d.status !== "ok");
      for (const d of issues) {
        const detail =
          d.status === "missing"
            ? `missing (required \`${d.required}\`)`
            : `installed \`${d.installed}\`, required \`${d.required}\``;
        const pkgNote = d.packageJson ? ` in \`${d.packageJson}\`` : "";
        lines.push(`- **${m.name}** peerDependency \`${d.name}\`: ${detail}${pkgNote}`);
      }
      const installHint = formatPeerDepInstallHint(issues);
      if (installHint) {
        lines.push(`  - Install: \`${installHint}\``);
      }
      if (m.nativeRebuild) {
        lines.push(`- **${m.name}**: upstream marks \`nativeRebuild: true\` (a new native binary / EAS build may be required; OTA alone may not suffice).`);
      }
    }
  }

  // Informational upstream notes (kept separate from action-required dependency alerts)
  const noteMounts = report.mounts.filter((m) => Boolean(m.sourceNotes?.trim()));
  if (noteMounts.length > 0) {
    lines.push("", "### Upstream Notes");
    for (const m of noteMounts) {
      const cleanNote = String(m.sourceNotes).trim().replace(/\r?\n+/g, " ");
      lines.push(`- **${m.name}**: ${cleanNote}`);
    }
  }

  // Verification output
  if (report.verification) {
    lines.push("", `### Verification (\`${report.verification.command}\`)`);
    lines.push(
      `Status: **${report.verification.ok ? "PASSED" : `FAILED (exit ${report.verification.exitCode})`}**`,
    );
    if (!report.verification.ok && report.verification.output) {
      const tail = report.verification.output.slice(-3500);
      lines.push("", "```text", tail, "```");
    }
  }

  return {
    title,
    body: `${lines.join("\n")}\n`,
  };
}
