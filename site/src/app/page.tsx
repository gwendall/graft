import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import {
  InstallSwitcher,
  SyncSurfaceShowcase,
  type HighlightedInstallTab,
} from "@/components/InteractiveSyncShowcase";
import { MultiForgePlayground } from "@/components/MultiForgePlayground";
import { WorkflowTabs, type HighlightedWorkflowTab } from "@/components/WorkflowTabs";
import { GraftLogo } from "@/components/GraftLogo";
import { highlightCode } from "@/lib/highlight";
import { assetPath } from "@/lib/paths";

const RAW_INSTALL_TABS = [
  {
    id: "npx",
    label: "npx (zero install)",
    lang: "bash",
    cmd: "npx graft-sync --help",
  },
  {
    id: "npm",
    label: "npm (global)",
    lang: "bash",
    cmd: "npm install -g graft-sync",
  },
  {
    id: "bun",
    label: "Bun",
    lang: "bash",
    cmd: "bunx graft-sync --help",
  },
  {
    id: "agent",
    label: "AI Agent Prompt",
    lang: "text",
    cmd: "Read https://raw.githubusercontent.com/gwendall/graft/main/llms.txt and set up graft in this project.",
  },
];

const HERO_STATUS_JSON = `[
  {
    "name": "ui-kit",
    "repo": "acme/design-system",
    "ref": "main",
    "state": "diverged",
    "resolvedVia": "remote-cache",
    "upstreamCommit": "f8e9d0a1b2c3",
    "lockedCommit": "a1b2c3d4e5f6",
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
      "branch": "graft/reconcile/ui-kit",
      "prUrl": "https://github.com/acme/design-system/pull/new/graft%2Freconcile%2Fui-kit"
    }
  ]
}`;

const RAW_WORKFLOWS = [
  {
    id: "cli",
    label: "CLI Workflow",
    subtitle: "Network-first add, 3-way merge pull, worktree PR push & optional <50ms local watch",
    lang: "bash",
    docsHref: "/docs/reference/cli",
    code: `# 1. Mount a folder straight from any Git host (no local clone needed)
graft add ui-kit \\
  --repo acme/design-system \\
  --from packages/ui/src \\
  --to src/vendor/ui-kit \\
  --exclude "**/*.{test,spec}.*" \\
  --fork "theme.ts"

# 2. Pull upstream updates safely (real Git 3-way merge when both sides changed)
graft pull

# 3. Fixed a bug locally? Push a clean PR branch straight back upstream!
graft push ui-kit --branch graft/fix-composer --commit "fix(ui): keyboard" --remote

# 4. Optional: link local checkout once per machine for <50ms zero-symlink watch
graft link acme/design-system ~/code/design-system
graft watch`,
  },
  {
    id: "ts",
    label: "TypeScript / ESM API",
    subtitle: "graft-sync — zero runtime dependencies, full TypeScript declarations",
    lang: "typescript",
    docsHref: "/docs/reference/api",
    code: `import {
  addMount,
  pullMount,
  pushMount,
  reconcileMounts,
  checkMounts,
  watchMounts,
} from "graft-sync";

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
    label: "Autonomous CI Action",
    subtitle: "Bidirectional sync on a cron or dispatch — verifies tests BEFORE pushing upstream",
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
    label: "AI Coding Agents",
    subtitle: "Built-in @graft-source provenance headers + deterministic --json & exit codes",
    lang: "typescript",
    docsHref: "/docs/skill",
    code: `// @graft-source acme/design-system:packages/ui/src/Composer.tsx@f8e9d0a
// Synced by graft. Edit upstream or run \`graft push\` to send local fixes upstream.
"use client";

export function Composer({ placeholder = "Message..." }: ComposerProps) {
  // Any coding agent (Claude Code, Codex, Cursor, Antigravity) immediately sees
  // where the master lives, preserves prologues like "use client", and can run:
  //   graft status --json
  //   graft push ui-kit --branch graft/fix-composer --commit "fix: ..." --remote
}`,
  },
];

const COMPARISON_ROWS = [
  { name: "Monorepo", network: "Yes", realFiles: "Yes", merge: "N/A", biPush: "Yes", forks: "Hard", watch: "Yes", provenance: "No", lockIn: "No" },
  { name: "Private npm", network: "Tokens", realFiles: "No (node_modules)", merge: "No", biPush: "Hard", forks: "No", watch: "Slow", provenance: "No", lockIn: "No" },
  { name: "DIY bash / rsync", network: "Rarely", realFiles: "Yes", merge: "No (overwrites)", biPush: "Fragile", forks: "No", watch: "Hacky", provenance: "No", lockIn: "Yes" },
  { name: "git submodule", network: "Yes", realFiles: "Awkward", merge: "Painful", biPush: "Awkward", forks: "No", watch: "No", provenance: "No", lockIn: "No" },
  { name: "git subtree", network: "Yes", realFiles: "Yes", merge: "Yes", biPush: "Clunky history", forks: "No", watch: "No", provenance: "No", lockIn: "Yes" },
  { name: "vendir / shadcn", network: "Yes", realFiles: "Yes", merge: "No (1-way)", biPush: "No", forks: "No", watch: "No", provenance: "No", lockIn: "Yes" },
  { name: "Copybara", network: "Heavy infra", realFiles: "Yes", merge: "Limited", biPush: "Complex", forks: "No", watch: "No", provenance: "No", lockIn: "Yes" },
  { name: "graft", network: "Yes (Any Git)", realFiles: "Yes", merge: "Real 3-way", biPush: "PR worktree", forks: "Yes (--fork)", watch: "<50ms opt.", provenance: "@graft-source", lockIn: "Zero lock-in", highlight: true },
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
  const jsonReconcileHtml = await highlightCode(HERO_RECONCILE_JSON, "json");

  return (
    <div className="min-h-screen overflow-x-clip bg-[var(--bg)] text-[var(--ink)]">
      <Navbar active="home" />

      {/* Hero Section (solid surfaces, zero floating pills, zero gradient text) */}
      <section className="grid-bg relative overflow-hidden pt-16 pb-20 sm:pt-24 sm:pb-24">
        <div className="mx-auto max-w-6xl px-5 text-center sm:px-6">
          <p className="m-0 font-mono text-sm text-emerald-400">
            Network-first source sync · Zero dependencies · Any Git forge
          </p>

          <h1 className="mx-auto mt-4 max-w-4xl text-4xl leading-[1.08] font-bold tracking-[-0.03em] text-white sm:text-5xl">
            Share real source folders across Git repos.{" "}
            <span className="text-emerald-400">No monorepos, no submodules.</span>
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-[var(--ink-muted)]">
            Sync folders over HTTPS or SSH from{" "}
            <span className="text-white">GitHub, GitLab, Bitbucket, Codeberg, Forgejo, Azure DevOps, or any Git server</span>{" "}
            with zero local clone required. Real Git 3-way merges, worktree-isolated PR pushes,
            intentional per-file forks, and built-in AI-agent provenance.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="rounded-lg bg-emerald-400 px-5 py-2.5 text-sm font-semibold text-[#05120d] no-underline transition-colors hover:bg-emerald-300"
            >
              Get Started (2 Min)
            </Link>
            <a
              href={assetPath("/llms.txt")}
              className="rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface)] px-5 py-2.5 font-mono text-sm font-medium text-white no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              Agent Guide (/llms.txt)
            </a>
            <Link
              href="/docs/reference/cli"
              className="rounded-lg border border-[var(--hairline)] px-4 py-2.5 text-sm text-[var(--ink-muted)] no-underline transition-colors hover:border-[var(--hairline-strong)] hover:text-white"
            >
              CLI Reference
            </Link>
          </div>

          <div className="mt-10">
            <InstallSwitcher tabs={installTabs} />
          </div>

          <div className="mt-12">
            <SyncSurfaceShowcase
              jsonStatusHtml={jsonStatusHtml}
              jsonReconcileHtml={jsonReconcileHtml}
            />
          </div>
        </div>
      </section>

      {/* Measured Benchmarks + Engineering Architecture (single divided surface, no box clutter) */}
      <section className="border-t border-[var(--hairline)] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="surface-panel grid grid-cols-2 divide-y divide-[var(--hairline)] overflow-hidden rounded-xl sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            {[
              { value: "0 deps", label: "Pure ESM · Node 20+ & Bun" },
              { value: "~414 ms", label: "graft add on 1,000 files" },
              { value: "~216 ms", label: "1,000-file SHA-256 audit" },
              { value: "6 / 6 CI", label: "Linux, macOS, Windows & Bun" },
            ].map((stat) => (
              <div key={stat.label} className="px-5 py-5">
                <div className="text-2xl font-bold tracking-tight text-white">{stat.value}</div>
                <div className="mt-1 text-sm text-[var(--ink-muted)]">{stat.label}</div>
              </div>
            ))}
          </div>

          <div className="mt-16">
            <p className="m-0 font-mono text-sm text-emerald-400">
              Engineered for real teams &amp; coding agents
            </p>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-white">
              Ordinary committed files. Extraordinary Git plumbing underneath.
            </h2>

            <div className="mt-8 grid gap-x-10 gap-y-8 border-t border-[var(--hairline)] pt-8 md:grid-cols-2">
              {[
                {
                  title: "Network-first bare blobless cache",
                  meta: "Zero local clone",
                  body: "Clones --bare --filter=blob:none into ~/.cache/graft and reads directly from Git trees. Unused 4 MB assets elsewhere in upstream are never fetched. Automatically falls back on legacy non-filter servers.",
                },
                {
                  title: "Real Git 3-way merge + deep ancestor recovery",
                  meta: "Zero silent overwrites",
                  body: "When both repos edit a file, graft locates the true common ancestor (even 100+ commits behind a shallow cache) and runs git merge-file. Preserves CRLF, UTF-8 BOM, and POSIX +x permissions.",
                },
                {
                  title: "Worktree-isolated PR pushes & intentional forks",
                  meta: "Bidirectional",
                  body: "Push consumer bugfixes upstream via an ephemeral sparse worktree with @graft-source headers cleanly stripped. Mark product overrides with --fork so they stay green in CI and never leak upstream.",
                },
                {
                  title: "Zero symlinks, zero lock-in, <50ms local watch",
                  meta: "Metro / Next / Xcode safe",
                  body: "Grafted files are ordinary source files. Delete graft tomorrow and every app still builds. Optional `graft link` + `graft watch` (or `--poll` in Docker/WSL2) mirrors local edits atomically.",
                },
              ].map((item) => (
                <div key={item.title}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h3 className="m-0 text-base font-semibold text-white">{item.title}</h3>
                    <span className="font-mono text-sm text-emerald-400">{item.meta}</span>
                  </div>
                  <p className="mt-2 mb-0 text-base leading-relaxed text-[var(--ink-muted)]">{item.body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Interactive Multi-Forge Generator */}
      <section className="border-t border-[var(--hairline)] bg-[#0b100e] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="m-0 font-mono text-sm text-teal-400">Zero GitHub lock-in</p>
              <h2 className="mt-2 text-2xl font-bold tracking-tight text-white">
                Interactive Multi-Forge Config &amp; PR URL Generator
              </h2>
              <p className="mt-2 max-w-2xl text-base text-[var(--ink-muted)]">
                Pick your Git forge — every URL normalizes across HTTPS and SSH, strips embedded tokens,
                routes cleanly through corporate <code className="font-mono text-sm text-emerald-300">HTTP_PROXY</code>, and is verified live in CI.
              </p>
            </div>
            <Link
              href="/docs/guides/multi-forge"
              className="rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface)] px-4 py-2 text-sm font-medium text-white no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              Multi-Forge Docs →
            </Link>
          </div>

          <MultiForgePlayground />
        </div>
      </section>

      {/* Workflows & API Showcase */}
      <section className="border-t border-[var(--hairline)] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-8">
            <p className="m-0 font-mono text-sm text-emerald-400">CLI, TypeScript API, CI &amp; Agents</p>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-white">
              Fits into every developer loop and autonomous pipeline.
            </h2>
          </div>

          <WorkflowTabs tabs={workflowTabs} />
        </div>
      </section>

      {/* Comparison Matrix */}
      <section className="border-t border-[var(--hairline)] bg-[#0b100e] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="m-0 font-mono text-sm text-emerald-400">Honest comparison</p>
              <h2 className="mt-2 text-2xl font-bold tracking-tight text-white">
                How Graft compares to existing approaches
              </h2>
            </div>
            <Link
              href="/docs/faq"
              className="text-sm font-medium text-emerald-300 no-underline hover:text-emerald-200"
            >
              Read full FAQ &amp; trade-offs →
            </Link>
          </div>

          <div className="surface-panel overflow-hidden rounded-xl">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-sm text-[var(--ink-muted)]">
                    <th className="px-4 py-3.5 font-semibold text-white">Approach</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Over Network</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Real Files</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">3-Way Merge</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Bidirectional PR</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Per-File Forks</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Local Watch</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">AI Provenance</th>
                    <th className="px-3.5 py-3.5 font-medium whitespace-nowrap">Zero Lock-In</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--hairline)]">
                  {COMPARISON_ROWS.map((row) => (
                    <tr
                      key={row.name}
                      className={
                        row.highlight
                          ? "bg-emerald-400/[0.08] font-medium text-white"
                          : "text-[var(--ink-muted)] hover:bg-white/[0.02]"
                      }
                    >
                      <td className="px-4 py-3 font-semibold whitespace-nowrap text-white">
                        {row.highlight ? <span className="text-emerald-300">{row.name}</span> : row.name}
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.network}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.realFiles}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.merge}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.biPush}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.forks}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.watch}</td>
                      <td className="px-3.5 py-3 font-mono whitespace-nowrap">{row.provenance}</td>
                      <td className="px-3.5 py-3 whitespace-nowrap">{row.lockIn}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      {/* Bottom CTA */}
      <section className="border-t border-[var(--hairline)] py-20">
        <div className="mx-auto max-w-4xl px-5 text-center sm:px-6">
          <h2 className="text-4xl font-bold tracking-tight text-white">
            Share code across repos in 60 seconds.
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-base text-[var(--ink-muted)]">
            118 unit, chaos, security, and live multi-forge simulation tests verified on Ubuntu, macOS, Windows, Node 20/22, and Bun.
          </p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="rounded-lg bg-emerald-400 px-5 py-2.5 text-sm font-semibold text-[#05120d] no-underline transition-colors hover:bg-emerald-300"
            >
              Read Quickstart
            </Link>
            <Link
              href="/docs"
              className="rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface)] px-5 py-2.5 text-sm font-medium text-white no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              Browse Documentation
            </Link>
            <a
              href="https://github.com/gwendall/graft"
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-[var(--hairline)] px-5 py-2.5 text-sm text-[var(--ink-muted)] no-underline transition-colors hover:border-[var(--hairline-strong)] hover:text-white"
            >
              Star on GitHub ↗
            </a>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[var(--hairline)] py-10">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-5 text-sm text-[var(--ink-dim)] sm:flex-row sm:px-6">
          <div className="flex items-center gap-2.5">
            <GraftLogo className="h-5 w-5" />
            <span>Graft · MIT License · Zero runtime dependencies</span>
          </div>
          <div className="flex flex-wrap items-center gap-5">
            <Link href="/docs" className="no-underline hover:text-white">Docs</Link>
            <Link href="/docs/reference/cli" className="no-underline hover:text-white">CLI</Link>
            <Link href="/docs/guides/security" className="no-underline hover:text-white">Security</Link>
            <a href={assetPath("/llms.txt")} className="font-mono no-underline hover:text-white">llms.txt</a>
            <a href={assetPath("/skill.md")} className="font-mono no-underline hover:text-white">skill.md</a>
            <a
              href="https://github.com/gwendall/graft"
              target="_blank"
              rel="noreferrer"
              className="no-underline hover:text-white"
            >
              GitHub ↗
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
