"use client";

import { useMemo, useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";
import { tokenizeJson, tokenizeShell, type HighlightToken } from "@/lib/clientHighlight";
import { handleTablistKeyDown } from "@/lib/keyboard";

function HighlightedTokens({ tokens }: { tokens: HighlightToken[] }) {
  return (
    <>
      {tokens.map((tok, i) => (
        <span key={i} style={{ color: tok.color }}>
          {tok.text}
        </span>
      ))}
    </>
  );
}

interface ForgePreset {
  id: string;
  name: string;
  repoSpec: string;
  canonicalKey: string;
  prUrl: (branch: string) => string | null;
  note: string;
}

const FORGE_PRESETS: ForgePreset[] = [
  {
    id: "github",
    name: "GitHub / GHE",
    repoSpec: "acme/design-system",
    canonicalKey: "acme/design-system",
    prUrl: (b) => `https://github.com/acme/design-system/pull/new/${encodeURIComponent(b)}`,
    note: "HTTPS <-> SSH auto-fallback; GHE self-hosted URLs also auto-generate /pull/new/ links.",
  },
  {
    id: "gitlab",
    name: "GitLab",
    repoSpec: "gitlab:acme/platform/design/ui-kit",
    canonicalKey: "gitlab:acme/platform/design/ui-kit",
    prUrl: (b) => `https://gitlab.com/acme/platform/design/ui-kit/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(b)}`,
    note: "Full support for arbitrary-depth GitLab Cloud & self-hosted nested subgroups + custom ports.",
  },
  {
    id: "bitbucket-server",
    name: "Bitbucket",
    repoSpec: "https://bitbucket.corp.io/scm/PLAT/ui-kit.git",
    canonicalKey: "bitbucket.corp.io/scm/PLAT/ui-kit",
    prUrl: (b) => `https://bitbucket.corp.io/projects/PLAT/repos/ui-kit/pull-requests?create&sourceBranch=refs/heads/${encodeURIComponent(b)}`,
    note: "Handles Bitbucket Cloud and Server / Data Center /scm/ paths + non-filter fallback.",
  },
  {
    id: "codeberg",
    name: "Codeberg",
    repoSpec: "codeberg:open-org/ui-kit",
    canonicalKey: "codeberg:open-org/ui-kit",
    prUrl: (b) => `https://codeberg.org/open-org/ui-kit/compare/${encodeURIComponent(b)}`,
    note: "First-class shorthand with HTTPS <-> SSH normalization and /compare/ PR URLs.",
  },
  {
    id: "forgejo",
    name: "Gitea / Forgejo",
    repoSpec: "https://forgejo.internal/git-forge/core/ui-kit.git",
    canonicalKey: "forgejo.internal/git-forge/core/ui-kit",
    prUrl: (b) => `https://forgejo.internal/git-forge/core/ui-kit/compare/${encodeURIComponent(b)}`,
    note: "Supports self-hosted instances, custom ports, and reverse-proxy subpath mounts.",
  },
  {
    id: "azure",
    name: "Azure DevOps",
    repoSpec: "azure:contoso/payments/ui-kit",
    canonicalKey: "azure:contoso/payments/ui-kit",
    prUrl: (b) => `https://dev.azure.com/contoso/payments/_git/ui-kit/pullrequestcreate?sourceRef=${encodeURIComponent(b)}`,
    note: "Normalizes dev.azure.com/.../_git/..., ssh.dev.azure.com:v3/..., and *.visualstudio.com.",
  },
  {
    id: "codecommit",
    name: "CodeCommit",
    repoSpec: "https://git-codecommit.us-east-1.amazonaws.com/v1/repos/ui-kit",
    canonicalKey: "git-codecommit.us-east-1.amazonaws.com/v1/repos/ui-kit",
    prUrl: () => null,
    note: "Works over IAM credential helper HTTPS or SSH; strips embedded credentials automatically.",
  },
  {
    id: "srht",
    name: "SourceHut",
    repoSpec: "srht:~alice/ui-kit",
    canonicalKey: "srht:~alice/ui-kit",
    prUrl: () => null,
    note: "Supports srht: / sourcehut: shorthand, HTTPS, and git@git.sr.ht SSH.",
  },
];

export function MultiForgePlayground() {
  const [forgeId, setForgeId] = useState("gitlab");
  const [mountName, setMountName] = useState("ui-kit");
  const [fromPath, setFromPath] = useState("packages/ui/src");
  const [toPath, setToPath] = useState("src/vendor/ui-kit");
  const [withFork, setWithFork] = useState(true);

  const forge = FORGE_PRESETS.find((f) => f.id === forgeId) ?? FORGE_PRESETS[0];
  const safeName = mountName.trim() || "ui-kit";
  const safeFrom = fromPath.trim() || "src";
  const safeTo = toPath.trim() || "vendor/ui-kit";
  const branchName = `graft/fix-${safeName}`;

  const addCmd = [
    `graft add ${safeName}`,
    `  --repo ${forge.repoSpec}`,
    `  --from ${safeFrom}`,
    `  --to ${safeTo}`,
    `  --exclude "**/*.{test,spec}.*"`,
    ...(withFork ? [`  --fork "theme.ts"`] : []),
  ].join(" \\\n");

  const linkCmd = `graft link ${forge.canonicalKey} ~/code/${safeName}`;
  const prLink = forge.prUrl(branchName);

  const manifestJson = JSON.stringify(
    {
      version: 1,
      mounts: {
        [safeName]: {
          repo: forge.repoSpec,
          from: safeFrom,
          to: safeTo,
          ref: "main",
          exclude: ["**/*.{test,spec}.*"],
          ...(withFork ? { forked: ["theme.ts"] } : {}),
          header: true,
        },
      },
    },
    null,
    2,
  );

  const addCmdTokens = useMemo(() => tokenizeShell(addCmd), [addCmd]);
  const linkCmdTokens = useMemo(() => tokenizeShell(linkCmd), [linkCmd]);
  const manifestJsonTokens = useMemo(() => tokenizeJson(manifestJson), [manifestJson]);

  return (
    <div id="playground" className="scroll-mt-24">
      <div className="surface-panel overflow-hidden rounded-xl">
        {/* Real Underline Tabs integrated at the top of the panel */}
        <div
          role="tablist"
          aria-label="Git forge"
          className="no-scrollbar flex items-center gap-1 overflow-x-auto overflow-y-hidden border-b border-[var(--hairline)] bg-[var(--surface-elevated)] px-4"
        >
          {FORGE_PRESETS.map((preset, idx) => {
            const active = preset.id === forge.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => setForgeId(preset.id)}
                onKeyDown={(e) =>
                  handleTablistKeyDown(e, idx, FORGE_PRESETS.length, (next) => setForgeId(FORGE_PRESETS[next].id))
                }
                className={`cursor-pointer border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap transition-colors ${
                  active
                    ? "border-[var(--accent)] text-[var(--ink)]"
                    : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink)]"
                }`}
              >
                {preset.name}
              </button>
            );
          })}
        </div>

        {/* Inputs Row */}
        <div className="grid gap-4 border-b border-[var(--hairline)] bg-[var(--surface)] p-5 sm:grid-cols-4">
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">Mount name</span>
            <input
              type="text"
              value={mountName}
              onChange={(e) => setMountName(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 font-mono text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">--from</span>
            <input
              type="text"
              value={fromPath}
              onChange={(e) => setFromPath(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 font-mono text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">--to</span>
            <input
              type="text"
              value={toPath}
              onChange={(e) => setToPath(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[var(--bg)] px-3 py-2 font-mono text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            />
          </label>
          <div className="flex items-end">
            <button
              type="button"
              aria-pressed={withFork}
              onClick={() => setWithFork((v) => !v)}
              className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-2 font-mono text-sm transition-colors ${
                withFork
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                  : "border-[var(--hairline)] bg-[var(--bg)] text-[var(--ink-muted)]"
              }`}
            >
              <span>--fork theme.ts</span>
              <span>{withFork ? "ON" : "OFF"}</span>
            </button>
          </div>
        </div>

        {/* Output Grid (always dark crisp code surface) */}
        <div className="dark-surface grid divide-y divide-white/10 bg-[var(--code-bg)] text-[#e6edf3] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="min-w-0 divide-y divide-white/10">
            <div className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-mono text-sm">
                  <span className="text-[#9ca3af]">1. Network-first mount</span>
                  <span className="text-[#6b7280]">Shell</span>
                </div>
                <CopyTextButton text={addCmd} tone="dark" />
              </div>
              <pre className="dark-surface m-0 overflow-x-auto overflow-y-hidden font-mono text-sm leading-relaxed text-[#e6edf3]">
                <code>
                  <HighlightedTokens tokens={addCmdTokens} />
                </code>
              </pre>
            </div>

            <div className="p-5">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-mono text-sm">
                  <span className="text-[#9ca3af]">2. Optional local link</span>
                  <span className="text-[#6b7280]">Shell</span>
                </div>
                <CopyTextButton text={linkCmd} tone="dark" />
              </div>
              <pre className="dark-surface m-0 overflow-x-auto overflow-y-hidden font-mono text-sm leading-relaxed text-[#e6edf3]">
                <code>
                  <HighlightedTokens tokens={linkCmdTokens} />
                </code>
              </pre>
            </div>

            <div className="bg-[#0b0c0e] p-5 text-sm text-[#a1a1aa]">
              <p className="m-0 text-[#e4e4e7]">{forge.note}</p>
              {prLink && (
                <p className="mt-2 mb-0 truncate font-mono text-sm text-emerald-400">
                  PR: {prLink}
                </p>
              )}
            </div>
          </div>

          <div className="min-w-0 p-5">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono text-sm">
                <span className="text-[#9ca3af]">graft.json (portable, no local paths)</span>
                <span className="text-[#6b7280]">JSON</span>
              </div>
              <CopyTextButton text={manifestJson} tone="dark" />
            </div>
            <pre className="dark-surface m-0 overflow-x-auto overflow-y-hidden font-mono text-sm leading-relaxed text-[#e6edf3]">
              <code>
                <HighlightedTokens tokens={manifestJsonTokens} />
              </code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
