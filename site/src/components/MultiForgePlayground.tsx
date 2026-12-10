"use client";

import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";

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
    name: "GitLab Subgroups",
    repoSpec: "gitlab:acme/platform/design/ui-kit",
    canonicalKey: "gitlab:acme/platform/design/ui-kit",
    prUrl: (b) => `https://gitlab.com/acme/platform/design/ui-kit/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(b)}`,
    note: "Full support for arbitrary-depth GitLab Cloud & self-hosted nested subgroups + custom ports.",
  },
  {
    id: "bitbucket-server",
    name: "Bitbucket Server / DC",
    repoSpec: "https://bitbucket.corp.io/scm/PLAT/ui-kit.git",
    canonicalKey: "bitbucket.corp.io/scm/PLAT/ui-kit",
    prUrl: (b) => `https://bitbucket.corp.io/projects/PLAT/repos/ui-kit/pull-requests?create&sourceBranch=refs/heads/${encodeURIComponent(b)}`,
    note: "Handles Bitbucket Cloud (bitbucket:ws/repo) and Server / Data Center /scm/ paths + non-filter fallback.",
  },
  {
    id: "codeberg",
    name: "Codeberg",
    repoSpec: "codeberg:open-org/ui-kit",
    canonicalKey: "codeberg:open-org/ui-kit",
    prUrl: (b) => `https://codeberg.org/open-org/ui-kit/compare/${encodeURIComponent(b)}`,
    note: "First-class shorthand with automatic HTTPS <-> SSH normalization and /compare/ PR URLs.",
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
    note: "Normalizes dev.azure.com/.../_git/..., ssh.dev.azure.com:v3/..., and *.visualstudio.com identically.",
  },
  {
    id: "codecommit",
    name: "AWS CodeCommit",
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

  return (
    <div id="playground" className="scroll-mt-20">
      <div className="mb-5 flex flex-wrap gap-2">
        {FORGE_PRESETS.map((preset) => {
          const active = preset.id === forge.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => setForgeId(preset.id)}
              className={`cursor-pointer rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors ${
                active
                  ? "border-emerald-400/40 bg-emerald-400/14 text-emerald-200"
                  : "border-[var(--hairline)] bg-[var(--surface)] text-[var(--ink-muted)] hover:border-[var(--hairline-strong)] hover:text-white"
              }`}
            >
              {preset.name}
            </button>
          );
        })}
      </div>

      <div className="surface-panel overflow-hidden rounded-xl">
        {/* Controls Row */}
        <div className="grid gap-3 border-b border-[var(--hairline)] bg-[var(--surface-elevated)] p-4 sm:grid-cols-4">
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">Mount Name</span>
            <input
              type="text"
              value={mountName}
              onChange={(e) => setMountName(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[#090d0c] px-3 py-2 font-mono text-sm text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">--from (upstream)</span>
            <input
              type="text"
              value={fromPath}
              onChange={(e) => setFromPath(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[#090d0c] px-3 py-2 font-mono text-sm text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block font-mono text-sm text-[var(--ink-dim)]">--to (consumer)</span>
            <input
              type="text"
              value={toPath}
              onChange={(e) => setToPath(e.target.value)}
              className="w-full rounded-lg border border-[var(--hairline)] bg-[#090d0c] px-3 py-2 font-mono text-sm text-white outline-none focus:border-emerald-400/50"
            />
          </label>
          <div className="flex items-end">
            <button
              type="button"
              onClick={() => setWithFork((v) => !v)}
              className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-2 font-mono text-sm transition-colors ${
                withFork
                  ? "border-emerald-400/40 bg-emerald-400/12 text-emerald-200"
                  : "border-[var(--hairline)] bg-[#090d0c] text-[var(--ink-muted)]"
              }`}
            >
              <span>--fork theme.ts</span>
              <span>{withFork ? "ON" : "OFF"}</span>
            </button>
          </div>
        </div>

        {/* Output Grid (flat tonal split, zero nested bordered boxes) */}
        <div className="grid divide-y divide-[var(--hairline)] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="min-w-0 divide-y divide-[var(--hairline)] bg-[#070b0a]">
            <div className="p-5">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="font-mono text-sm text-emerald-300">
                  1. Network-first mount (zero local clone)
                </span>
                <CopyTextButton text={addCmd} />
              </div>
              <pre className="m-0 overflow-x-auto font-mono text-sm leading-relaxed text-[#d4ebe2]">
                <code>{addCmd}</code>
              </pre>
            </div>

            <div className="p-5">
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="font-mono text-sm text-teal-300">
                  2. Optional local link (HTTPS &amp; SSH key)
                </span>
                <CopyTextButton text={linkCmd} />
              </div>
              <pre className="m-0 overflow-x-auto font-mono text-sm text-[#b4d6ca]">
                <code>{linkCmd}</code>
              </pre>
            </div>

            <div className="p-5 text-sm text-[var(--ink-muted)]">
              <p className="m-0 text-white">{forge.note}</p>
              {prLink && (
                <p className="mt-2 mb-0 truncate font-mono text-sm text-emerald-300">
                  PR link: {prLink}
                </p>
              )}
            </div>
          </div>

          <div className="min-w-0 bg-[#070b0a] p-5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="font-mono text-sm text-[var(--ink-dim)]">
                Portable graft.json (zero machine paths)
              </span>
              <CopyTextButton text={manifestJson} />
            </div>
            <pre className="m-0 overflow-x-auto font-mono text-sm leading-relaxed text-[#c9e6db]">
              <code>{manifestJson}</code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
