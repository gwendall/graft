import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import {
  InstallSwitcher,
  SyncSurfaceShowcase,
  type HighlightedInstallTab,
  type HighlightedSimStep,
} from "@/components/InteractiveSyncShowcase";
import { MultiForgePlayground } from "@/components/MultiForgePlayground";
import { WorkflowTabs, type HighlightedWorkflowTab } from "@/components/WorkflowTabs";
import { GraftLogo } from "@/components/GraftLogo";
import { highlightCode } from "@/lib/highlight";
import { assetPath } from "@/lib/paths";

const RAW_INSTALL_TABS = [
  { id: "npx", label: "npx", lang: "bash", cmd: "npx graft-sync --help" },
  { id: "npm", label: "npm -g", lang: "bash", cmd: "npm install -g graft-sync" },
  { id: "bun", label: "Bun", lang: "bash", cmd: "bunx graft-sync --help" },
  {
    id: "agent",
    label: "AI Agent",
    lang: "text",
    cmd: "Read https://raw.githubusercontent.com/gwendall/graft/main/llms.txt and set up graft in this project.",
  },
];

const RAW_SIM_STEPS = [
  {
    id: "add",
    stepNum: "01",
    label: "add",
    command: 'graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork "theme.ts"',
    statusTag: "in-sync",
    statusTone: "emerald" as const,
    summary: "Fetches only packages/ui/src via a bare blobless cache. Commits real source files with @graft-source headers and marks theme.ts as a consumer fork.",
    upstreamMeta: "main @ a1b2c3d",
    consumerMeta: "2 files · 1 forked",
    upstreamLang: "tsx",
    consumerLang: "tsx",
    upstreamCode: `// packages/ui/src/Composer.tsx
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#059669";
export const radius = 12;`,
    consumerCode: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d
// Synced by graft. Edit upstream or run \`graft push\`.
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts (forked)
export const accent = "#2563eb";
export const radius = 12;`,
    terminalLines: [
      { text: "$ graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork theme.ts", tone: "white" as const },
      { text: "  bare/blobless cache ready (0 unused blobs fetched)", tone: "dim" as const },
      { text: "  + Composer.tsx   stamped @graft-source", tone: "emerald" as const },
      { text: "  + theme.ts       stamped @graft-source · forked", tone: "teal" as const },
      { text: "✓ Added ui-kit @ a1b2c3d -> src/vendor/ui-kit (184 ms)", tone: "emerald" as const },
    ],
  },
  {
    id: "diverge",
    stepNum: "02",
    label: "diverge",
    command: "graft status --fetch",
    statusTag: "diverged",
    statusTone: "amber" as const,
    summary: "Upstream adds submitOnEnter and bumps radius to 16. Meanwhile, you add autoFocus locally in your consumer app.",
    upstreamMeta: "main @ f8e9d0a",
    consumerMeta: "1 local edit · 1 forked",
    upstreamLang: "tsx",
    consumerLang: "tsx",
    upstreamCode: `// packages/ui/src/Composer.tsx (f8e9d0a)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#059669";
export const radius = 16;`,
    consumerCode: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d
// Synced by graft. Edit upstream or run \`graft push\`.
export function Composer({ placeholder = "Message..." }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts (forked, stays green in check)
export const accent = "#2563eb";
export const radius = 12;`,
    terminalLines: [
      { text: "$ graft status --fetch", tone: "white" as const },
      { text: "  ui-kit   diverged   acme/design-system@main (a1b2c3d -> f8e9d0a)", tone: "amber" as const },
      { text: "  • Composer.tsx   local edit + upstream update (3-way merge ready)", tone: "amber" as const },
      { text: "  • theme.ts       forked (merges on pull, skipped on push)", tone: "teal" as const },
    ],
  },
  {
    id: "pull",
    stepNum: "03",
    label: "pull",
    command: "graft pull ui-kit",
    statusTag: "3-way merged",
    statusTone: "emerald" as const,
    summary: "Runs git merge-file against common ancestor a1b2c3d. Both edits merge cleanly; theme.ts keeps your brand accent while picking up radius = 16.",
    upstreamMeta: "main @ f8e9d0a",
    consumerMeta: "merged cleanly · exit 0",
    upstreamLang: "tsx",
    consumerLang: "tsx",
    upstreamCode: `// packages/ui/src/Composer.tsx (f8e9d0a)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts
export const accent = "#059669";
export const radius = 16;`,
    consumerCode: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\`.
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// src/vendor/ui-kit/theme.ts (forked · 3-way merged)
export const accent = "#2563eb";
export const radius = 16;`,
    terminalLines: [
      { text: "$ graft pull ui-kit", tone: "white" as const },
      { text: "  base ancestor a1b2c3d resolved from bare cache", tone: "dim" as const },
      { text: "  M Composer.tsx   3-way merged (0 conflicts)", tone: "emerald" as const },
      { text: "  M theme.ts       3-way merged (fork preserved)", tone: "teal" as const },
      { text: "✓ Pulled ui-kit @ f8e9d0a (exit 0)", tone: "emerald" as const },
    ],
  },
  {
    id: "push",
    stepNum: "04",
    label: "push",
    command: 'graft push ui-kit --branch graft/fix-autofocus --commit "fix(ui): mobile autoFocus" --remote',
    statusTag: "PR opened",
    statusTone: "teal" as const,
    summary: "Commits inside an isolated sparse worktree, strips @graft-source headers, skips forked theme.ts, pushes the branch, and prints the PR link.",
    upstreamMeta: "graft/fix-autofocus @ 7c4e12b",
    consumerMeta: "graft.json pinned to main",
    upstreamLang: "tsx",
    consumerLang: "tsx",
    upstreamCode: `// packages/ui/src/Composer.tsx (headers stripped on PR branch)
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}

// packages/ui/src/theme.ts (untouched, fork never leaks)
export const accent = "#059669";
export const radius = 16;`,
    consumerCode: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\`.
export function Composer({ placeholder = "Message...", submitOnEnter = true }) {
  const [text, setText] = useState("");
  return <Input autoFocus value={text} onChange={setText} placeholder={placeholder} />;
}`,
    terminalLines: [
      { text: '$ graft push ui-kit --branch graft/fix-autofocus --commit "fix(ui): mobile autoFocus" --remote', tone: "white" as const },
      { text: "  sparse worktree -> stripped @graft-source headers", tone: "dim" as const },
      { text: "  ↑ Composer.tsx   (skipped forked: theme.ts)", tone: "teal" as const },
      { text: "✓ Pushed graft/fix-autofocus (7c4e12b) to origin", tone: "emerald" as const },
      { text: "  PR: https://github.com/acme/design-system/pull/new/graft%2Ffix-autofocus", tone: "teal" as const },
    ],
  },
  {
    id: "reconcile",
    stepNum: "05",
    label: "reconcile",
    command: 'graft reconcile --remote --verify "pnpm test" --json',
    statusTag: "CI converged",
    statusTone: "emerald" as const,
    summary: "In CI on a schedule, pulls upstream, runs --verify before pushing (exits 3 on test failure with zero pushes), and stays idempotent on repeat runs.",
    upstreamMeta: "graft/reconcile/ui-kit",
    consumerMeta: "verified · exit 0",
    upstreamLang: "bash",
    consumerLang: "json",
    upstreamCode: `# Exit codes for CI & AI agents:
# 0  converged cleanly & --verify passed
# 1  structural or source error
# 2  merge conflicts written (stops before push)
# 3  --verify failed (zero commits pushed)`,
    consumerCode: `{
  "exitCode": 0,
  "changedLocal": false,
  "pushedUpstream": false,
  "verification": { "cmd": "pnpm test", "passed": true },
  "mounts": [
    { "name": "ui-kit", "action": "noop", "remoteUpToDate": true }
  ]
}`,
    terminalLines: [
      { text: '$ graft reconcile --remote --verify "pnpm test" --json', tone: "white" as const },
      { text: "  verify: running `pnpm test` before remote push...", tone: "dim" as const },
      { text: "  verify: passed (1.42s)", tone: "emerald" as const },
      { text: "  ui-kit: remote tree matches (skipping force-push)", tone: "teal" as const },
      { text: "✓ Converged (exit 0)", tone: "emerald" as const },
    ],
  },
];

const HERO_STATUS_JSON = `[
  {
    "name": "ui-kit",
    "repo": "acme/design-system",
    "ref": "main",
    "state": "diverged",
    "resolvedVia": "remote-cache",
    "localEdits": ["Composer.tsx"],
    "upstreamUpdates": ["Composer.tsx", "theme.ts"],
    "forked": ["theme.ts"],
    "conflicts": []
  }
]`;

const HERO_RECONCILE_JSON = `{
  "exitCode": 0,
  "changedLocal": true,
  "pushedUpstream": true,
  "verification": {
    "cmd": "pnpm test",
    "passed": true,
    "durationMs": 1420
  },
  "mounts": [
    {
      "name": "ui-kit",
      "action": "merged-and-pushed",
      "branch": "graft/reconcile/ui-kit"
    }
  ]
}`;

const RAW_WORKFLOWS = [
  {
    id: "cli",
    label: "CLI",
    subtitle: "Network-first add, 3-way merge pull, worktree PR push & optional <50ms watch",
    lang: "bash",
    docsHref: "/docs/reference/cli",
    code: `# 1. Mount a folder straight from any Git host (no local clone needed)
graft add ui-kit \\
  --repo acme/design-system \\
  --from packages/ui/src \\
  --to src/vendor/ui-kit \\
  --exclude "**/*.{test,spec}.*" \\
  --fork "theme.ts"

# 2. Pull upstream updates with real Git 3-way merge
graft pull

# 3. Push local fixes back upstream as an isolated PR branch
graft push ui-kit --branch graft/fix-composer --commit "fix(ui): keyboard" --remote

# 4. Optional: link local checkout once per machine for <50ms watch
graft link acme/design-system ~/code/design-system
graft watch`,
  },
  {
    id: "ts",
    label: "TypeScript API",
    subtitle: "graft-sync: pure ESM, zero dependencies, strict TypeScript declarations",
    lang: "typescript",
    docsHref: "/docs/reference/api",
    code: `import { addMount, pushMount, reconcileMounts } from "graft-sync";

addMount(cwd, {
  name: "ui-kit",
  repo: "gitlab:acme/platform/design-system",
  from: "packages/ui/src",
  to: "src/vendor/ui-kit",
  forked: ["theme.ts"],
});

const pushed = pushMount(cwd, {
  mountName: "ui-kit",
  branch: "graft/fix-ui",
  commitMessage: "fix(ui): polish keyboard focus",
  remote: true,
});
console.log(pushed[0].prUrl);

const rec = reconcileMounts(cwd, { remote: true, verify: "pnpm test" });
console.log(rec.exitCode, rec.pushedUpstream);`,
  },
  {
    id: "ci",
    label: "GitHub Action",
    subtitle: "Autonomous bidirectional sync that verifies tests before pushing upstream",
    lang: "yaml",
    docsHref: "/docs/guides/workflows-and-agents",
    code: `name: Graft Reconcile
on:
  schedule:
    - cron: "*/30 * * * *"
  repository_dispatch:
    types: [graft-upstream-updated]

jobs:
  reconcile:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          token: \${{ secrets.GRAFT_SYNC_TOKEN }}
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: |
          git config --global url."https://x-access-token:\${GRAFT_SYNC_TOKEN}@github.com/".insteadOf "https://github.com/"
          npx --yes graft-sync@0.4.0 reconcile --remote --verify "pnpm test" --json > reconcile.json
        env:
          GRAFT_SYNC_TOKEN: \${{ secrets.GRAFT_SYNC_TOKEN }}`,
  },
  {
    id: "agent",
    label: "AI Agents",
    subtitle: "Built-in @graft-source provenance headers + deterministic --json & exit codes",
    lang: "tsx",
    docsHref: "/docs/skill",
    code: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\`.
"use client";

export function Composer({ placeholder = "Message..." }: ComposerProps) {
  // Coding agents immediately see where the master lives and can run:
  //   graft status --json
  //   graft push ui-kit --branch graft/fix-composer --commit "fix: ..." --remote
}`,
  },
];

const COMPARISON_ROWS = [
  { name: "Monorepo", network: "Yes", realFiles: "Yes", merge: "N/A", biPush: "Yes", forks: "Hard", watch: "Yes", lockIn: "No" },
  { name: "Private npm", network: "Tokens", realFiles: "No", merge: "No", biPush: "Hard", forks: "No", watch: "Slow", lockIn: "No" },
  { name: "DIY rsync", network: "Rarely", realFiles: "Yes", merge: "No", biPush: "Fragile", forks: "No", watch: "Hacky", lockIn: "Yes" },
  { name: "git submodule", network: "Yes", realFiles: "Awkward", merge: "Painful", biPush: "Awkward", forks: "No", watch: "No", lockIn: "No" },
  { name: "git subtree", network: "Yes", realFiles: "Yes", merge: "Yes", biPush: "Clunky", forks: "No", watch: "No", lockIn: "Yes" },
  { name: "vendir", network: "Yes", realFiles: "Yes", merge: "No", biPush: "No", forks: "No", watch: "No", lockIn: "Yes" },
  { name: "Copybara", network: "Heavy infra", realFiles: "Yes", merge: "Limited", biPush: "Complex", forks: "No", watch: "No", lockIn: "Yes" },
  { name: "graft", network: "Any Git", realFiles: "Yes", merge: "3-way", biPush: "PR worktree", forks: "--fork", watch: "<50ms opt.", lockIn: "Zero", highlight: true },
];

export default async function HomePage() {
  const installTabs: HighlightedInstallTab[] = await Promise.all(
    RAW_INSTALL_TABS.map(async (t) => ({
      id: t.id,
      label: t.label,
      cmd: t.cmd,
      highlightedHtml: await highlightCode(t.cmd, t.lang),
    })),
  );

  const simSteps: HighlightedSimStep[] = await Promise.all(
    RAW_SIM_STEPS.map(async (s) => ({
      id: s.id,
      stepNum: s.stepNum,
      label: s.label,
      command: s.command,
      commandHtml: await highlightCode(s.command, "bash"),
      statusTag: s.statusTag,
      statusTone: s.statusTone,
      summary: s.summary,
      upstreamMeta: s.upstreamMeta,
      consumerMeta: s.consumerMeta,
      upstreamHtml: await highlightCode(s.upstreamCode, s.upstreamLang),
      consumerHtml: await highlightCode(s.consumerCode, s.consumerLang),
      terminalLines: s.terminalLines,
    })),
  );

  const workflowTabs: HighlightedWorkflowTab[] = await Promise.all(
    RAW_WORKFLOWS.map(async (w) => ({
      id: w.id,
      label: w.label,
      subtitle: w.subtitle,
      docsHref: w.docsHref,
      code: w.code,
      highlightedHtml: await highlightCode(w.code, w.lang),
    })),
  );

  const jsonStatusHtml = await highlightCode(HERO_STATUS_JSON, "json");
  const jsonStatusCmdHtml = await highlightCode("graft status --json", "bash");
  const jsonReconcileHtml = await highlightCode(HERO_RECONCILE_JSON, "json");
  const jsonReconcileCmdHtml = await highlightCode('graft reconcile --remote --verify "pnpm test" --json', "bash");

  return (
    <div className="min-h-screen overflow-x-clip bg-[var(--bg)] text-[var(--ink)]">
      <Navbar active="home" />

      <main id="main-content" tabIndex={-1} className="outline-none">
      {/* Hero: pure neutral canvas, generous whitespace, zero grid or pill slop */}
      <section className="pt-20 pb-24 sm:pt-28 sm:pb-28">
        <div className="mx-auto max-w-6xl px-5 text-center sm:px-6">
          <h1 className="mx-auto max-w-4xl text-4xl leading-[1.08] font-bold tracking-[-0.03em] text-[var(--ink)] sm:text-5xl">
            Share real source folders across Git repos.{" "}
            <span className="text-[var(--accent)]">No monorepos, no submodules.</span>
          </h1>

          <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-[var(--ink-muted)]">
            Sync source code over HTTPS or SSH from GitHub, GitLab, Bitbucket, Codeberg, Forgejo,
            Azure DevOps, or any Git server, with zero local clone required, real Git 3-way merge,
            and worktree-isolated PR pushes.
          </p>

          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="rounded-lg bg-[var(--accent)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-cta-ink)] no-underline transition-colors hover:bg-[var(--accent-hover)]"
            >
              Get Started
            </Link>
            <a
              href={assetPath("/llms.txt")}
              className="rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface)] px-5 py-2.5 font-mono text-sm font-medium text-[var(--ink)] no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              /llms.txt
            </a>
            <Link
              href="/docs/reference/cli"
              className="rounded-lg border border-[var(--hairline)] px-4 py-2.5 text-sm text-[var(--ink-muted)] no-underline transition-colors hover:border-[var(--hairline-strong)] hover:text-[var(--ink)]"
            >
              CLI Reference
            </Link>
          </div>

          <div className="mt-12">
            <InstallSwitcher tabs={installTabs} />
          </div>

          <div className="mt-16">
            <SyncSurfaceShowcase
              steps={simSteps}
              jsonStatusRaw={HERO_STATUS_JSON}
              jsonStatusHtml={jsonStatusHtml}
              jsonStatusCmdHtml={jsonStatusCmdHtml}
              jsonReconcileRaw={HERO_RECONCILE_JSON}
              jsonReconcileHtml={jsonReconcileHtml}
              jsonReconcileCmdHtml={jsonReconcileCmdHtml}
            />
          </div>
        </div>
      </section>

      {/* Editorial Metrics + Architecture (no boxed KPI cards, no repetitive eyebrow kickers) */}
      <section className="border-t border-[var(--hairline)] py-24 sm:py-28">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="grid grid-cols-2 gap-y-8 border-b border-[var(--hairline)] pb-14 sm:grid-cols-4 sm:gap-x-8">
            {[
              { value: "0 deps", label: "Pure ESM · Node 20+ & Bun" },
              { value: "~414 ms", label: "graft add on 1,000 files" },
              { value: "~216 ms", label: "1,000-file SHA-256 check" },
              { value: "6 / 6 CI", label: "Linux, macOS, Windows, Bun" },
            ].map((stat) => (
              <div key={stat.label}>
                <div className="font-mono text-2xl font-bold tracking-tight text-[var(--ink)]">{stat.value}</div>
                <div className="mt-1.5 text-sm text-[var(--ink-muted)]">{stat.label}</div>
              </div>
            ))}
          </div>

          <div className="mt-16">
            <h2 className="m-0 text-2xl font-bold tracking-tight text-[var(--ink)]">
              Ordinary committed files. Real Git plumbing underneath.
            </h2>

            <div className="mt-10 grid gap-x-12 gap-y-10 md:grid-cols-2">
              {[
                {
                  title: "Bare blobless remote cache",
                  body: "Clones --bare --filter=blob:none and reads directly from Git trees. Unused assets elsewhere in upstream are never fetched, with automatic fallback on legacy servers.",
                },
                {
                  title: "Real 3-way merge + deep ancestor recovery",
                  body: "Fetches the exact common ancestor commit even 100+ commits behind a shallow cache and runs git merge-file, preserving CRLF, UTF-8 BOM, and POSIX +x permissions.",
                },
                {
                  title: "Worktree-isolated PRs & intentional forks",
                  body: "Pushes local bugfixes upstream via an ephemeral sparse worktree with headers stripped. Mark product overrides with --fork so they stay green in CI and never leak upstream.",
                },
                {
                  title: "Zero symlinks, zero lock-in, optional watch",
                  body: "Delete graft tomorrow and every repo still builds unchanged. Link a local checkout once per machine for <50ms atomic watch (safe for Expo, Metro, Next.js, Xcode, Docker).",
                },
              ].map((item) => (
                <div key={item.title} className="border-t border-[var(--hairline)] pt-5">
                  <h3 className="m-0 text-base font-semibold text-[var(--ink)]">{item.title}</h3>
                  <p className="mt-2.5 mb-0 text-base leading-relaxed text-[var(--ink-muted)]">{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Multi-Forge Generator */}
      <section className="border-t border-[var(--hairline)] bg-[var(--bg-subtle)] py-24 sm:py-28">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-10 flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="m-0 text-2xl font-bold tracking-tight text-[var(--ink)]">
                Works on any Git forge
              </h2>
              <p className="mt-2.5 mb-0 max-w-2xl text-base text-[var(--ink-muted)]">
                Normalizes HTTPS and SSH keys, strips embedded tokens, routes through corporate{" "}
                <code className="font-mono text-sm text-[var(--ink)]">HTTP_PROXY</code>, and is tested live in CI.
              </p>
            </div>
            <Link
              href="/docs/guides/multi-forge"
              className="text-sm font-medium text-[var(--accent-ink)] no-underline hover:underline"
            >
              Multi-forge guide →
            </Link>
          </div>

          <MultiForgePlayground />
        </div>
      </section>

      {/* Workflows & API */}
      <section className="border-t border-[var(--hairline)] py-24 sm:py-28">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-10">
            <h2 className="m-0 text-2xl font-bold tracking-tight text-[var(--ink)]">
              CLI, TypeScript API, CI &amp; AI Agents
            </h2>
          </div>

          <WorkflowTabs tabs={workflowTabs} />
        </div>
      </section>

      {/* Comparison Matrix */}
      <section className="border-t border-[var(--hairline)] bg-[var(--bg-subtle)] py-24 sm:py-28">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-10 flex flex-wrap items-end justify-between gap-4">
            <h2 className="m-0 text-2xl font-bold tracking-tight text-[var(--ink)]">
              How Graft compares
            </h2>
            <Link
              href="/docs/faq"
              className="text-sm font-medium text-[var(--accent-ink)] no-underline hover:underline"
            >
              Read full FAQ &amp; trade-offs →
            </Link>
          </div>

          <div className="surface-panel overflow-hidden rounded-xl">
            <div className="overflow-x-auto overflow-y-hidden">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-sm text-[var(--ink-muted)]">
                    <th className="px-4 py-3.5 font-semibold text-[var(--ink)]">Approach</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">Network</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">Real Files</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">3-Way Merge</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">PR Push</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">Forks</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">Watch</th>
                    <th className="px-4 py-3.5 font-medium whitespace-nowrap">Lock-In</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--hairline)]">
                  {COMPARISON_ROWS.map((row) => (
                    <tr
                      key={row.name}
                      className={
                        row.highlight
                          ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                          : "text-[var(--ink-muted)]"
                      }
                    >
                      <td className="px-4 py-3.5 font-semibold whitespace-nowrap text-[var(--ink)]">
                        {row.highlight ? <span className="text-[var(--accent-ink)]">{row.name}</span> : row.name}
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.network}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.realFiles}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.merge}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.biPush}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.forks}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.watch}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{row.lockIn}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* Bottom CTA */}
      <section className="border-t border-[var(--hairline)] py-24 sm:py-28">
        <div className="mx-auto max-w-4xl px-5 text-center sm:px-6">
          <h2 className="text-4xl font-bold tracking-tight text-[var(--ink)]">
            Share code across repos in 60 seconds.
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-base text-[var(--ink-muted)]">
            118 unit, security, and live multi-forge simulation tests verified on Linux, macOS, Windows, Node 20/22, and Bun.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="rounded-lg bg-[var(--accent)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-cta-ink)] no-underline transition-colors hover:bg-[var(--accent-hover)]"
            >
              Read Quickstart
            </Link>
            <Link
              href="/docs"
              className="rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface)] px-5 py-2.5 text-sm font-medium text-[var(--ink)] no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              Documentation
            </Link>
            <a
              href="https://github.com/gwendall/graft"
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-[var(--hairline)] px-5 py-2.5 text-sm text-[var(--ink-muted)] no-underline transition-colors hover:border-[var(--hairline-strong)] hover:text-[var(--ink)]"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-[var(--hairline)] py-10">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-5 text-sm text-[var(--ink-dim)] sm:flex-row sm:px-6">
          <div className="flex items-center gap-2.5">
            <GraftLogo className="h-5 w-5" />
            <span>Graft · MIT License · Zero dependencies</span>
          </div>
          <div className="flex flex-wrap items-center gap-5">
            <Link href="/docs" className="no-underline hover:text-[var(--ink)]">Docs</Link>
            <Link href="/docs/reference/cli" className="no-underline hover:text-[var(--ink)]">CLI</Link>
            <Link href="/docs/guides/security" className="no-underline hover:text-[var(--ink)]">Security</Link>
            <a href={assetPath("/llms.txt")} className="font-mono no-underline hover:text-[var(--ink)]">llms.txt</a>
            <a href={assetPath("/skill.md")} className="font-mono no-underline hover:text-[var(--ink)]">skill.md</a>
            <a
              href="https://github.com/gwendall/graft"
              target="_blank"
              rel="noreferrer"
              className="no-underline hover:text-[var(--ink)]"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
