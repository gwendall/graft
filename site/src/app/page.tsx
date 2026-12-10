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

      {/* Hero Section */}
      <section className="hero-aura grid-bg relative overflow-hidden pt-14 pb-20 sm:pt-20 sm:pb-24">
        <div className="mx-auto max-w-6xl px-5 text-center sm:px-6">
          <div className="mb-6 inline-flex max-w-full items-center gap-2 rounded-full border border-emerald-400/20 bg-emerald-400/[0.06] px-3.5 py-1 text-[11.5px] text-emerald-200 sm:text-[12.5px]">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--emerald)]" />
            <span className="truncate">
              Network-First Source Sync · Zero Runtime Deps · Any Git Forge
            </span>
          </div>

          <h1 className="mx-auto max-w-4xl text-[38px] leading-[1.06] font-bold tracking-[-0.032em] text-white sm:text-[62px]">
            Share real source folders across Git repos.{" "}
            <span className="graft-text">No monorepos, no submodules.</span>
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-[16px] leading-relaxed text-[var(--ink-muted)] sm:text-[18px]">
            Sync folders over HTTPS or SSH from{" "}
            <span className="text-white/95">GitHub, GitLab, Bitbucket, Codeberg, Forgejo, Azure DevOps, or any Git server</span>{" "}
            with zero local clone required. Real Git 3-way merges, worktree-isolated PR pushes,
            intentional per-file forks, and built-in AI-agent provenance.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="graft-gradient rounded-full px-6 py-3 text-[14.5px] font-semibold text-[#04140e] no-underline shadow-lg shadow-emerald-500/25 transition hover:brightness-110"
            >
              Get Started (2 Min)
            </Link>
            <a
              href={assetPath("/llms.txt")}
              className="rounded-full border border-[var(--hairline-strong)] bg-white/5 px-5 py-3 font-mono text-[13px] font-medium text-white no-underline transition hover:bg-white/10"
            >
              Agent Guide (/llms.txt)
            </a>
            <Link
              href="/docs/reference/cli"
              className="rounded-full border border-[var(--hairline)] px-4 py-3 text-[13.5px] text-[var(--ink-muted)] no-underline transition hover:border-white/25 hover:text-white"
            >
              CLI Reference
            </Link>
          </div>

          <div className="mt-9">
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

      {/* Measured Benchmarks + 4 Core Pillars */}
      <section className="border-t border-[var(--hairline)] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { value: "0 deps", label: "Pure ESM · Node 20+ & Bun" },
              { value: "~414 ms", label: "graft add on 1,000 mixed files" },
              { value: "~216 ms", label: "Full 1,000-file SHA-256 audit" },
              { value: "6 / 6 CI", label: "Linux, macOS, Windows & Bun" },
            ].map((stat) => (
              <div key={stat.label} className="glass-panel rounded-2xl px-4 py-4">
                <div className="text-[24px] font-bold tracking-tight text-white">{stat.value}</div>
                <div className="mt-1 text-[12px] text-[var(--ink-muted)]">{stat.label}</div>
              </div>
            ))}
          </div>

          <div className="mt-16">
            <div className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.14em] text-emerald-400">
              Engineered for Real Teams &amp; Coding Agents
            </div>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
              Ordinary committed files. Extraordinary Git plumbing underneath.
            </h2>

            <div className="mt-8 grid gap-4 md:grid-cols-2">
              {[
                {
                  title: "Network-first bare blobless cache",
                  badge: "Zero local clone",
                  body: "Clones --bare --filter=blob:none into ~/.cache/graft and reads directly from Git trees. Unused 4 MB assets elsewhere in upstream are never fetched. Automatically falls back on legacy non-filter servers.",
                },
                {
                  title: "Real Git 3-way merge + deep ancestor recovery",
                  badge: "Zero silent overwrites",
                  body: "When both repos edit a file, graft locates the true common ancestor (even 100+ commits behind a shallow cache) and runs git merge-file. Preserves CRLF, UTF-8 BOM, and POSIX +x permissions.",
                },
                {
                  title: "Worktree-isolated PR pushes & intentional forks",
                  badge: "Bidirectional",
                  body: "Push consumer bugfixes upstream via an ephemeral sparse worktree with @graft-source headers cleanly stripped. Mark product overrides with --fork so they stay green in CI and never leak upstream.",
                },
                {
                  title: "Zero symlinks, zero lock-in, <50ms local watch",
                  badge: "Metro / Next / Xcode safe",
                  body: "Grafted files are ordinary source files. Delete graft tomorrow and every app still builds. Optional `graft link` + `graft watch` (or `--poll` in Docker/WSL2) mirrors local edits atomically.",
                },
              ].map((card) => (
                <div key={card.title} className="glass-panel rounded-2xl p-6 transition hover:border-emerald-400/25">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="m-0 text-[16.5px] font-semibold text-white">{card.title}</h3>
                    <span className="shrink-0 rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
                      {card.badge}
                    </span>
                  </div>
                  <p className="mt-2.5 mb-0 text-[14px] leading-relaxed text-[var(--ink-muted)]">{card.body}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Interactive Multi-Forge Generator */}
      <section className="border-t border-[var(--hairline)] bg-[#090f0d] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.14em] text-teal-400">
                Zero GitHub Lock-In
              </div>
              <h2 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
                Interactive Multi-Forge Config &amp; PR URL Generator
              </h2>
              <p className="mt-2 max-w-2xl text-[14.5px] text-[var(--ink-muted)]">
                Pick your Git forge — every URL normalizes across HTTPS and SSH, strips embedded tokens,
                routes cleanly through corporate <code className="font-mono text-emerald-300">HTTP_PROXY</code>, and is verified live in CI.
              </p>
            </div>
            <Link
              href="/docs/guides/multi-forge"
              className="rounded-full border border-[var(--hairline-strong)] bg-white/5 px-4 py-2 text-[13px] font-medium text-white no-underline transition hover:bg-white/10"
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
            <div className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.14em] text-emerald-400">
              CLI, TypeScript API, CI &amp; Agents
            </div>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
              Fits into every developer loop and autonomous pipeline.
            </h2>
          </div>

          <WorkflowTabs tabs={workflowTabs} />
        </div>
      </section>

      {/* Comparison Matrix */}
      <section className="border-t border-[var(--hairline)] bg-[#090f0d] py-20">
        <div className="mx-auto max-w-6xl px-5 sm:px-6">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.14em] text-emerald-400">
                Honest Comparison
              </div>
              <h2 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">
                How Graft compares to existing approaches
              </h2>
            </div>
            <Link
              href="/docs/faq"
              className="text-[13.5px] font-medium text-emerald-300 no-underline hover:text-emerald-200"
            >
              Read full FAQ &amp; trade-offs →
            </Link>
          </div>

          <div className="glass-panel overflow-hidden rounded-2xl">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--hairline-strong)] bg-white/[0.03] text-[11.5px] uppercase tracking-wider text-[var(--ink-dim)]">
                    <th className="px-4 py-3.5 font-semibold text-white">Approach</th>
                    <th className="px-3 py-3.5">Over Network</th>
                    <th className="px-3 py-3.5">Real Files</th>
                    <th className="px-3 py-3.5">3-Way Merge</th>
                    <th className="px-3 py-3.5">Bidirectional PR</th>
                    <th className="px-3 py-3.5">Per-File Forks</th>
                    <th className="px-3 py-3.5">Local Watch</th>
                    <th className="px-3 py-3.5">AI Provenance</th>
                    <th className="px-3 py-3.5">Zero Lock-In</th>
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
                      <td className="px-4 py-3 font-semibold text-white">
                        {row.highlight ? <span className="text-emerald-300">{row.name}</span> : row.name}
                      </td>
                      <td className="px-3 py-3">{row.network}</td>
                      <td className="px-3 py-3">{row.realFiles}</td>
                      <td className="px-3 py-3">{row.merge}</td>
                      <td className="px-3 py-3">{row.biPush}</td>
                      <td className="px-3 py-3">{row.forks}</td>
                      <td className="px-3 py-3">{row.watch}</td>
                      <td className="px-3 py-3 font-mono text-[12px]">{row.provenance}</td>
                      <td className="px-3 py-3">{row.lockIn}</td>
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
          <h2 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">
            Share code across repos in 60 seconds.
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-[15.5px] text-[var(--ink-muted)]">
            118 unit, chaos, security, and live multi-forge simulation tests verified on Ubuntu, macOS, Windows, Node 20/22, and Bun.
          </p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/docs/getting-started/quickstart"
              className="graft-gradient rounded-full px-6 py-3 text-[14.5px] font-semibold text-[#04140e] no-underline shadow-lg shadow-emerald-500/25 transition hover:brightness-110"
            >
              Read Quickstart
            </Link>
            <Link
              href="/docs"
              className="rounded-full border border-[var(--hairline-strong)] bg-white/5 px-5 py-3 text-[14px] font-medium text-white no-underline transition hover:bg-white/10"
            >
              Browse Documentation
            </Link>
            <a
              href="https://github.com/gwendall/graft"
              target="_blank"
              rel="noreferrer"
              className="rounded-full border border-[var(--hairline)] px-5 py-3 text-[14px] text-[var(--ink-muted)] no-underline transition hover:border-white/25 hover:text-white"
            >
              Star on GitHub ↗
            </a>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[var(--hairline)] py-10">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-5 text-[12.5px] text-[var(--ink-dim)] sm:flex-row sm:px-6">
          <div className="flex items-center gap-2.5">
            <GraftLogo className="h-5 w-5" />
            <span>
              Graft · MIT License · Zero runtime dependencies
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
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
