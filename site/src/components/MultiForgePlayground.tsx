"use client";

import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";

interface ForgePreset {
  id: string;
  name: string;
  tag: string;
  repoSpec: string;
  canonicalKey: string;
  prUrl: (branch: string) => string | null;
  note: string;
}

const FORGE_PRESETS: ForgePreset[] = [
  {
    id: "github",
    name: "GitHub / GHE",
    tag: "owner/repo",
    repoSpec: "acme/design-system",
    canonicalKey: "acme/design-system",
    prUrl: (b) => `https://github.com/acme/design-system/pull/new/${encodeURIComponent(b)}`,
    note: "HTTPS <-> SSH auto-fallback; GHE self-hosted URLs also auto-generate /pull/new/ links.",
  },
  {
    id: "gitlab",
    name: "GitLab Subgroups",
    tag: "nested groups",
    repoSpec: "gitlab:acme/platform/design/ui-kit",
    canonicalKey: "gitlab:acme/platform/design/ui-kit",
    prUrl: (b) => `https://gitlab.com/acme/platform/design/ui-kit/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(b)}`,
    note: "Full support for arbitrary-depth GitLab Cloud & self-hosted nested subgroups + custom ports.",
  },
  {
    id: "bitbucket-server",
    name: "Bitbucket Server / DC",
    tag: "/scm/ + legacy",
    repoSpec: "https://bitbucket.corp.io/scm/PLAT/ui-kit.git",
    canonicalKey: "bitbucket.corp.io/scm/PLAT/ui-kit",
    prUrl: (b) => `https://bitbucket.corp.io/projects/PLAT/repos/ui-kit/pull-requests?create&sourceBranch=refs/heads/${encodeURIComponent(b)}`,
    note: "Handles Bitbucket Cloud (bitbucket:ws/repo) and Server / Data Center /scm/ paths + non-filter fallback.",
  },
  {
    id: "codeberg",
    name: "Codeberg",
    tag: "codeberg:",
    repoSpec: "codeberg:open-org/ui-kit",
    canonicalKey: "codeberg:open-org/ui-kit",
    prUrl: (b) => `https://codeberg.org/open-org/ui-kit/compare/${encodeURIComponent(b)}`,
    note: "First-class shorthand with automatic HTTPS <-> SSH normalization and /compare/ PR URLs.",
  },
  {
    id: "forgejo",
    name: "Gitea / Forgejo",
    tag: "self-hosted",
    repoSpec: "https://forgejo.internal/git-forge/core/ui-kit.git",
    canonicalKey: "forgejo.internal/git-forge/core/ui-kit",
    prUrl: (b) => `https://forgejo.internal/git-forge/core/ui-kit/compare/${encodeURIComponent(b)}`,
    note: "Supports self-hosted instances, custom ports, and reverse-proxy subpath mounts.",
  },
  {
    id: "azure",
    name: "Azure DevOps",
    tag: "azure:org/proj/repo",
    repoSpec: "azure:contoso/payments/ui-kit",
    canonicalKey: "azure:contoso/payments/ui-kit",
    prUrl: (b) => `https://dev.azure.com/contoso/payments/_git/ui-kit/pullrequestcreate?sourceRef=${encodeURIComponent(b)}`,
    note: "Normalizes dev.azure.com/.../_git/..., ssh.dev.azure.com:v3/..., and *.visualstudio.com identically.",
  },
  {
    id: "codecommit",
    name: "AWS CodeCommit",
    tag: "HTTPS / SSH",
    repoSpec: "https://git-codecommit.us-east-1.amazonaws.com/v1/repos/ui-kit",
    canonicalKey: "git-codecommit.us-east-1.amazonaws.com/v1/repos/ui-kit",
    prUrl: () => null,
    note: "Works over IAM credential helper HTTPS or SSH; strips embedded credentials automatically.",
  },
  {
    id: "srht",
    name: "SourceHut",
    tag: "srht:~user/repo",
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

  return (
    <div id="playground" className="scroll-mt-20">
      <div className="mb-6 flex flex-wrap gap-1.5">
        {FORGE_PRESETS.map((preset) => {
          const active = preset.id === forge.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => setForgeId(preset.id)}
              className={`flex cursor-pointer items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-[12.5px] font-medium transition ${
                active
                  ? "border-emerald-400/40 bg-emerald-400/15 text-emerald-200"
                  : "border-white/10 bg-white/[0.03] text-[var(--ink-muted)] hover:border-white/20 hover:text-white"
              }`}
            >
              <span>{preset.name}</span>
              <span className="font-mono text-[10.5px] opacity-60">{preset.tag}</span>
            </button>
          );
        })}
      </div>

      <div className="glass-panel overflow-hidden rounded-2xl shadow-2xl shadow-black/50">
        {/* Controls Row */}
        <div className="grid gap-3 border-b border-[var(--hairline)] bg-white/[0.02] p-4 sm:grid-cols-4">
          <label className="block">
            <span className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-[var(--ink-dim)]">
              Mount Name
            </span>
            <input
              type="text"
              value={mountName}
              onChange={(e) => setMountName(e.target.value)}
              className="w-full rounded-lg border border-white/12 bg-[#070b0a] px-3 py-1.5 font-mono text-[12.5px] text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <label className="block">
            <span className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-[var(--ink-dim)]">
              --from (upstream)
            </span>
            <input
              type="text"
              value={fromPath}
              onChange={(e) => setFromPath(e.target.value)}
              className="w-full rounded-lg border border-white/12 bg-[#070b0a] px-3 py-1.5 font-mono text-[12.5px] text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <label className="block">
            <span className="mb-1 block font-mono text-[11px] uppercase tracking-wider text-[var(--ink-dim)]">
              --to (consumer)
            </span>
            <input
              type="text"
              value={toPath}
              onChange={(e) => setToPath(e.target.value)}
              className="w-full rounded-lg border border-white/12 bg-[#070b0a] px-3 py-1.5 font-mono text-[12.5px] text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <div className="flex items-end">
            <button
              type="button"
              onClick={() => setWithFork((v) => !v)}
              className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-1.5 font-mono text-[12px] transition ${
                withFork
                  ? "border-emerald-400/35 bg-emerald-400/12 text-emerald-200"
                  : "border-white/12 bg-[#070b0a] text-[var(--ink-muted)]"
              }`}
            >
              <span>--fork theme.ts</span>
              <span>{withFork ? "ON" : "OFF"}</span>
            </button>
          </div>
        </div>

        {/* Output Grid */}
        <div className="grid divide-y divide-[var(--hairline)] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="min-w-0 space-y-4 bg-[#060a09] p-5">
            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-[11px] uppercase tracking-wider text-emerald-300">
                  1. Network-first mount (zero local clone)
                </span>
                <CopyTextButton text={addCmd} />
              </div>
              <pre className="m-0 overflow-x-auto rounded-xl border border-white/8 bg-[#0a110f] p-3.5 font-mono text-[12.5px] leading-relaxed text-[#d4ebe2]">
                <code>{addCmd}</code>
              </pre>
            </div>

            <div>
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-[11px] uppercase tracking-wider text-teal-300">
                  2. Optional local link (canonical key matches HTTPS &amp; SSH)
                </span>
                <CopyTextButton text={linkCmd} />
              </div>
              <pre className="m-0 overflow-x-auto rounded-xl border border-white/8 bg-[#0a110f] p-3 font-mono text-[12px] text-[#b4d6ca]">
                <code>{linkCmd}</code>
              </pre>
            </div>

            <div className="rounded-xl border border-white/8 bg-white/[0.02] p-3.5 text-[12.5px] text-[var(--ink-muted)]">
              <div className="font-medium text-white">{forge.note}</div>
              {prLink && (
                <div className="mt-2 truncate font-mono text-[11.5px] text-emerald-300">
                  PR link on push: {prLink}
                </div>
              )}
            </div>
          </div>

          <div className="min-w-0 bg-[#060a09] p-5">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--ink-dim)]">
                Generated portable graft.json (zero machine paths)
              </span>
              <CopyTextButton text={manifestJson} />
            </div>
            <pre className="m-0 overflow-x-auto rounded-xl border border-white/8 bg-[#0a110f] p-4 font-mono text-[12.5px] leading-relaxed text-[#c9e6db]">
              <code>{manifestJson}</code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
