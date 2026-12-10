"use client";

import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";
import { assetPath } from "@/lib/paths";

export interface HighlightedInstallTab {
  id: string;
  label: string;
  cmd: string;
  highlightedHtml: string;
}

export function InstallSwitcher({ tabs }: { tabs: HighlightedInstallTab[] }) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? "npx");
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  return (
    <div className="mx-auto max-w-2xl">
      <div className="mb-2.5 flex flex-wrap items-center justify-center gap-1.5">
        {tabs.map((tab) => {
          const isActive = tab.id === active.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveId(tab.id)}
              className={`cursor-pointer rounded-full px-3 py-1 text-[12px] font-medium transition ${
                isActive
                  ? "border border-emerald-400/35 bg-emerald-400/14 text-emerald-200"
                  : "border border-white/10 bg-white/[0.03] text-[var(--ink-muted)] hover:border-white/20 hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div className="glass-panel flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left shadow-xl shadow-black/40">
        <div className="flex min-w-0 items-center gap-2.5 overflow-x-auto">
          <span className="select-none font-mono text-[13px] text-emerald-400">$</span>
          <div
            className="install-code-surface min-w-0 overflow-x-auto whitespace-nowrap"
            dangerouslySetInnerHTML={{ __html: active.highlightedHtml }}
          />
        </div>
        <CopyTextButton text={active.cmd} className="shrink-0" />
      </div>
    </div>
  );
}

interface SimStep {
  id: string;
  stepNum: string;
  label: string;
  command: string;
  badge: string;
  badgeTone: "emerald" | "amber" | "teal";
  summary: string;
  upstreamCommit: string;
  upstreamBranch: string;
  upstreamSnippet: string;
  consumerStatus: string;
  consumerSnippet: string;
  terminalLines: { text: string; tone?: "dim" | "emerald" | "amber" | "teal" | "white" }[];
}

const SIM_STEPS: SimStep[] = [
  {
    id: "add",
    stepNum: "01",
    label: "graft add",
    command: 'graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork "theme.ts"',
    badge: "in-sync",
    badgeTone: "emerald",
    summary: "Fetches ONLY packages/ui/src via a bare blobless cache (zero local clone). Commits real source files with @graft-source headers and marks theme.ts as an intentional consumer fork.",
    upstreamCommit: "a1b2c3d",
    upstreamBranch: "main",
    upstreamSnippet: `// packages/ui/src/Composer.tsx
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#10b981";
export const radius = 12;`,
    consumerStatus: "in-sync · 2 files · 1 forked",
    consumerSnippet: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d
// Synced by graft. Edit upstream or run \`graft push\` to send local fixes upstream.
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts  [forked]
export const accent = "#6366f1"; // custom brand color kept across pulls!
export const radius = 12;`,
    terminalLines: [
      { text: "$ graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork theme.ts", tone: "white" },
      { text: "  resolved remote bare/blobless cache (0 unused blobs downloaded)", tone: "dim" },
      { text: "  + Composer.tsx  (stamped @graft-source)", tone: "emerald" },
      { text: "  + theme.ts      (stamped @graft-source · marked forked)", tone: "teal" },
      { text: "✓ Added mount ui-kit @ a1b2c3d -> src/vendor/ui-kit (184 ms)", tone: "emerald" },
    ],
  },
  {
    id: "diverge",
    stepNum: "02",
    label: "Both sides edit",
    command: "graft status --fetch",
    badge: "diverged",
    badgeTone: "amber",
    summary: "Upstream adds keyboard shortcuts in Composer.tsx (commit f8e9d0a) AND bumps radius in theme.ts. Meanwhile, you fix a mobile focus bug on line 4 of Composer.tsx in your consumer app.",
    upstreamCommit: "f8e9d0a",
    upstreamBranch: "main",
    upstreamSnippet: `// packages/ui/src/Composer.tsx  (upstream commit f8e9d0a)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#10b981";
export const radius = 16; // upstream bumped radius`,
    consumerStatus: "diverged · 1 local edit · 1 forked",
    consumerSnippet: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d
// Synced by graft. Edit upstream or run \`graft push\` to send local fixes upstream.
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts  [forked]
export const accent = "#6366f1"; // stays green in graft check
export const radius = 12;`,
    terminalLines: [
      { text: "$ graft status --fetch", tone: "white" },
      { text: "  ui-kit   diverged   acme/design-system@main  (a1b2c3d -> f8e9d0a)", tone: "amber" },
      { text: "    • Composer.tsx   modified locally + updated upstream (3-way merge ready)", tone: "amber" },
      { text: "    • theme.ts       forked (will 3-way merge on pull; ignored by check/push)", tone: "teal" },
      { text: "  hint: run `graft pull` to 3-way merge upstream updates safely", tone: "dim" },
    ],
  },
  {
    id: "pull",
    stepNum: "03",
    label: "graft pull (3-way)",
    command: "graft pull ui-kit",
    badge: "merged cleanly",
    badgeTone: "emerald",
    summary: "Fetches base ancestor a1b2c3d and runs real git merge-file. Both upstream's submitOnEnter prop AND your local autoFocus fix survive cleanly — and theme.ts keeps your #6366f1 brand while picking up radius = 16.",
    upstreamCommit: "f8e9d0a",
    upstreamBranch: "main",
    upstreamSnippet: `// packages/ui/src/Composer.tsx  (upstream @ f8e9d0a)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#10b981";
export const radius = 16;`,
    consumerStatus: "local-edits · merged cleanly · exit 0",
    consumerSnippet: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\` to send local fixes upstream.
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts  [forked · 3-way merged!]
export const accent = "#6366f1"; // local fork preserved!
export const radius = 16;        // upstream update merged!`,
    terminalLines: [
      { text: "$ graft pull ui-kit", tone: "white" },
      { text: "  base ancestor a1b2c3d resolved from bare cache", tone: "dim" },
      { text: "  M Composer.tsx   3-way merged cleanly (0 conflicts)", tone: "emerald" },
      { text: "  M theme.ts       3-way merged cleanly (forked override preserved)", tone: "teal" },
      { text: "✓ Pulled ui-kit @ f8e9d0a (exit 0)", tone: "emerald" },
    ],
  },
  {
    id: "push",
    stepNum: "04",
    label: "graft push --remote",
    command: 'graft push ui-kit --branch graft/fix-autofocus --commit "fix(ui): mobile autoFocus" --remote',
    badge: "PR branch pushed",
    badgeTone: "teal",
    summary: "Opens an isolated sparse worktree, strips @graft-source headers, skips forked theme.ts, commits ONLY Composer.tsx, pushes graft/fix-autofocus to origin, and prints the PR link.",
    upstreamCommit: "7c4e12b",
    upstreamBranch: "graft/fix-autofocus (PR)",
    upstreamSnippet: `// packages/ui/src/Composer.tsx  (PR branch graft/fix-autofocus — headers stripped!)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts  (UNTOUCHED — consumer fork never leaks upstream!)
export const accent = "#10b981";
export const radius = 16;`,
    consumerStatus: "PR open · graft.json safely stays pinned to main",
    consumerSnippet: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\` to send local fixes upstream.
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}
// graft.json stays locked to main until PR merges so a pull never clobbers your fix!`,
    terminalLines: [
      { text: '$ graft push ui-kit --branch graft/fix-autofocus --commit "fix(ui): mobile autoFocus" --remote', tone: "white" },
      { text: "  isolated sparse worktree -> stripped @graft-source headers", tone: "dim" },
      { text: "  ↑ Composer.tsx  (skipped forked: theme.ts)", tone: "teal" },
      { text: "✓ Pushed graft/fix-autofocus (7c4e12b) to origin", tone: "emerald" },
      { text: "  PR: https://github.com/acme/design-system/pull/new/graft%2Ffix-autofocus", tone: "teal" },
    ],
  },
  {
    id: "reconcile",
    stepNum: "05",
    label: "graft reconcile (CI)",
    command: 'graft reconcile --remote --verify "pnpm test" --json',
    badge: "autonomous CI",
    badgeTone: "emerald",
    summary: "In CI on a cron or webhook, one command pulls upstream, merges 3-way, runs your test suite BEFORE pushing (exits 3 on test failure with zero remote pushes), and stays idempotent on every tick.",
    upstreamCommit: "7c4e12b",
    upstreamBranch: "graft/reconcile/ui-kit",
    upstreamSnippet: `// Upstream remote branch: graft/reconcile/ui-kit
// Tree SHA already matches -> remoteUpToDate: true (zero redundant force-pushes!)
// Deterministic exit codes:
//   0 = converged cleanly & --verify passed
//   1 = structural / source error
//   2 = merge conflict markers written (stops before push)
//   3 = --verify failed (zero commits pushed upstream)`,
    consumerStatus: "verified · idempotent · exit 0",
    consumerSnippet: `{
  "exitCode": 0,
  "changedLocal": false,
  "pushedUpstream": false,
  "verification": { "cmd": "pnpm test", "passed": true, "durationMs": 1420 },
  "mounts": [
    { "name": "ui-kit", "action": "noop", "remoteUpToDate": true }
  ]
}`,
    terminalLines: [
      { text: '$ graft reconcile --remote --verify "pnpm test" --json', tone: "white" },
      { text: "  verify: running `pnpm test` before remote push...", tone: "dim" },
      { text: "  verify: passed (1.42s)", tone: "emerald" },
      { text: "  ui-kit: remote branch graft/reconcile/ui-kit already matches tree SHA", tone: "teal" },
      { text: "✓ Reconcile converged (exit 0 · idempotent)", tone: "emerald" },
    ],
  },
];

export function SyncSurfaceShowcase({
  jsonStatusHtml,
  jsonReconcileHtml,
}: {
  jsonStatusHtml: string;
  jsonReconcileHtml: string;
}) {
  const [surface, setSurface] = useState<"simulator" | "gif" | "json">("simulator");
  const [stepIdx, setStepIdx] = useState(0);
  const [gifTab, setGifTab] = useState<"workflow" | "reconcile">("workflow");

  const step = SIM_STEPS[stepIdx];

  const badgeStyles =
    step.badgeTone === "emerald"
      ? "border-emerald-400/35 bg-emerald-400/12 text-emerald-300"
      : step.badgeTone === "amber"
        ? "border-amber-400/35 bg-amber-400/12 text-amber-300"
        : "border-teal-400/35 bg-teal-400/12 text-teal-300";

  return (
    <div className="mx-auto max-w-5xl text-left">
      {/* Top Surface Switcher */}
      <div className="mb-4 flex flex-wrap items-center justify-center gap-2">
        {[
          { id: "simulator" as const, label: "Interactive Sync Simulator", tag: "Live 5-step walkthrough" },
          { id: "gif" as const, label: "Real CLI Recording", tag: "14s terminal capture" },
          { id: "json" as const, label: "CI & Agent JSON", tag: "--json contract" },
        ].map((tab) => {
          const active = surface === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSurface(tab.id)}
              className={`flex cursor-pointer items-center gap-2 rounded-full border px-4 py-1.5 text-[13px] font-medium transition ${
                active
                  ? "border-emerald-400/40 bg-emerald-400/14 text-white shadow-sm shadow-emerald-500/20"
                  : "border-white/10 bg-white/[0.03] text-[var(--ink-muted)] hover:border-white/20 hover:text-white"
              }`}
            >
              <span>{tab.label}</span>
              <span className="hidden rounded-full bg-white/8 px-2 py-0.5 font-mono text-[10.5px] text-[var(--ink-dim)] sm:inline">
                {tab.tag}
              </span>
            </button>
          );
        })}
      </div>

      {/* Surface 1: Interactive 5-Step Simulator */}
      {surface === "simulator" && (
        <div className="panel-enter glass-panel overflow-hidden rounded-2xl shadow-2xl shadow-black/60">
          {/* Stepper Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-white/[0.02] px-4 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {SIM_STEPS.map((s, idx) => {
                const active = idx === stepIdx;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setStepIdx(idx)}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition ${
                      active
                        ? "bg-emerald-400/18 text-emerald-200 ring-1 ring-emerald-400/35"
                        : "text-[var(--ink-muted)] hover:bg-white/5 hover:text-white"
                    }`}
                  >
                    <span className="font-mono text-[10.5px] opacity-65">{s.stepNum}</span>
                    <span>{s.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setStepIdx((i) => (i > 0 ? i - 1 : SIM_STEPS.length - 1))}
                className="cursor-pointer rounded-md border border-white/10 bg-white/5 px-2.5 py-1 text-[11.5px] text-[var(--ink-muted)] hover:text-white"
                aria-label="Previous step"
              >
                ← Prev
              </button>
              <button
                type="button"
                onClick={() => setStepIdx((i) => (i + 1) % SIM_STEPS.length)}
                className="cursor-pointer rounded-md border border-emerald-400/30 bg-emerald-400/12 px-2.5 py-1 text-[11.5px] font-medium text-emerald-200 hover:bg-emerald-400/20"
                aria-label="Next step"
              >
                Next →
              </button>
            </div>
          </div>

          {/* Step Explanation Banner */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] bg-[#09100e] px-5 py-3">
            <p className="m-0 max-w-3xl text-[13px] leading-relaxed text-[#cfe0d9]">{step.summary}</p>
            <span className={`shrink-0 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${badgeStyles}`}>
              {step.badge}
            </span>
          </div>

          {/* Side-by-side Upstream <-> Consumer Code Views */}
          <div className="grid divide-y divide-[var(--hairline)] md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="min-w-0 bg-[#060a09] p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-mono text-[11.5px]">
                  <span className="h-2 w-2 rounded-full bg-teal-400" />
                  <span className="font-semibold text-white">Upstream</span>
                  <span className="text-[var(--ink-dim)]">acme/design-system</span>
                </div>
                <span className="rounded bg-white/6 px-2 py-0.5 font-mono text-[10.5px] text-teal-300">
                  {step.upstreamBranch} @ {step.upstreamCommit}
                </span>
              </div>
              <pre className="m-0 overflow-x-auto rounded-xl border border-white/6 bg-[#0a110f] p-3.5 font-mono text-[12px] leading-[1.6] text-[#c7ddd4]">
                <code>{step.upstreamSnippet}</code>
              </pre>
            </div>

            <div className="min-w-0 bg-[#060a09] p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-mono text-[11.5px]">
                  <span className="h-2 w-2 rounded-full bg-emerald-400" />
                  <span className="font-semibold text-white">Consumer</span>
                  <span className="text-[var(--ink-dim)]">acme/mobile-app</span>
                </div>
                <span className="rounded bg-white/6 px-2 py-0.5 font-mono text-[10.5px] text-emerald-300">
                  {step.consumerStatus}
                </span>
              </div>
              <pre className="m-0 overflow-x-auto rounded-xl border border-white/6 bg-[#0a110f] p-3.5 font-mono text-[12px] leading-[1.6] text-[#c7ddd4]">
                <code>{step.consumerSnippet}</code>
              </pre>
            </div>
          </div>

          {/* Terminal Output Footer */}
          <div className="border-t border-[var(--hairline)] bg-[#040706] px-5 py-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-[var(--ink-dim)]">
                Terminal Output
              </span>
              <CopyTextButton text={step.command} label="Copy command" />
            </div>
            <div className="space-y-1 font-mono text-[12px] leading-relaxed">
              {step.terminalLines.map((line, i) => {
                const toneClass =
                  line.tone === "emerald"
                    ? "text-emerald-300"
                    : line.tone === "amber"
                      ? "text-amber-300"
                      : line.tone === "teal"
                        ? "text-teal-300"
                        : line.tone === "dim"
                          ? "text-[var(--ink-dim)]"
                          : "text-white";
                return (
                  <div key={i} className={`overflow-x-auto whitespace-pre ${toneClass}`}>
                    {line.text}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Surface 2: Real Recorded CLI GIFs */}
      {surface === "gif" && (
        <div className="panel-enter glass-panel overflow-hidden rounded-2xl shadow-2xl shadow-black/60">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-white/[0.02] px-4 py-2.5">
            <div className="flex items-center gap-2">
              <span className="h-2.5 w-2.5 rounded-full bg-rose-400/70" />
              <span className="h-2.5 w-2.5 rounded-full bg-amber-400/70" />
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/70" />
              <span className="ml-2 font-mono text-[11.5px] text-[var(--ink-dim)]">
                Recorded live against real Git repos
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setGifTab("workflow")}
                className={`cursor-pointer rounded-lg px-2.5 py-1 text-[12px] font-medium transition ${
                  gifTab === "workflow"
                    ? "bg-emerald-400/18 text-emerald-200 ring-1 ring-emerald-400/35"
                    : "text-[var(--ink-muted)] hover:text-white"
                }`}
              >
                Core Workflow (add → pull → push)
              </button>
              <button
                type="button"
                onClick={() => setGifTab("reconcile")}
                className={`cursor-pointer rounded-lg px-2.5 py-1 text-[12px] font-medium transition ${
                  gifTab === "reconcile"
                    ? "bg-emerald-400/18 text-emerald-200 ring-1 ring-emerald-400/35"
                    : "text-[var(--ink-muted)] hover:text-white"
                }`}
              >
                CI Reconcile (--verify gate)
              </button>
            </div>
          </div>
          <div className="bg-[#060a09] p-3 sm:p-5">
            <img
              src={assetPath(gifTab === "workflow" ? "/media/demo-workflow.gif" : "/media/demo-reconcile.gif")}
              alt={
                gifTab === "workflow"
                  ? "graft add with --fork, status, 3-way merge pull, and worktree-isolated PR push"
                  : "graft reconcile with --verify blocking broken push and staying idempotent"
              }
              className="mx-auto w-full max-w-[860px] rounded-xl border border-white/10"
            />
          </div>
        </div>
      )}

      {/* Surface 3: Headless JSON Contract */}
      {surface === "json" && (
        <div className="panel-enter grid gap-4 md:grid-cols-2">
          <div className="glass-panel min-w-0 overflow-hidden rounded-2xl shadow-xl shadow-black/50">
            <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline)] bg-white/[0.02] px-4 py-2.5">
              <span className="min-w-0 truncate font-mono text-[12px] text-emerald-300">$ graft status --json</span>
              <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px] text-[var(--ink-dim)]">exit 0 / 1</span>
            </div>
            <div
              className="code-surface overflow-x-auto bg-[#060a09] p-4"
              dangerouslySetInnerHTML={{ __html: jsonStatusHtml }}
            />
          </div>

          <div className="glass-panel min-w-0 overflow-hidden rounded-2xl shadow-xl shadow-black/50">
            <div className="flex items-center justify-between gap-3 border-b border-[var(--hairline)] bg-white/[0.02] px-4 py-2.5">
              <span className="min-w-0 truncate font-mono text-[12px] text-teal-300">$ graft reconcile --remote --verify &quot;pnpm test&quot; --json</span>
              <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px] text-[var(--ink-dim)]">exit 0 / 1 / 2 / 3</span>
            </div>
            <div
              className="code-surface overflow-x-auto bg-[#060a09] p-4"
              dangerouslySetInnerHTML={{ __html: jsonReconcileHtml }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
