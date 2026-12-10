"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { assetPath } from "@/lib/paths";

interface SearchEntry {
  title: string;
  section: string;
  description: string;
  href: string;
  external?: boolean;
}

const SEARCH_INDEX: SearchEntry[] = [
  { title: "Quickstart (2 Min)", section: "Getting Started", description: "Install graft-sync, mount a remote folder, 3-way merge pull, and push an isolated PR branch.", href: "/docs/getting-started/quickstart" },
  { title: "How It Works", section: "Getting Started", description: "Zero-worktree Git reads, bare blobless partial clone cache, canonical hashing, 3-way merge, and provenance headers.", href: "/docs/guides/how-it-works" },
  { title: "Multi-Forge & Enterprise Proxies", section: "Guides", description: "GitHub, GHE, GitLab nested subgroups, Bitbucket Cloud/Server, Codeberg, Gitea/Forgejo, Azure DevOps, AWS CodeCommit, SourceHut & HTTP_PROXY.", href: "/docs/guides/multi-forge" },
  { title: "Teams, Forks & AI Agents", section: "Guides", description: "Multi-machine graft link, intentional --fork files, autonomous graft reconcile CI Action, and AI coding agent provenance.", href: "/docs/guides/workflows-and-agents" },
  { title: "Security & Threat Model", section: "Guides", description: "Untrusted manifest guards, symlink & Windows NTFS junction blocking, .git RCE protection, credential stripping, and atomic locks.", href: "/docs/guides/security" },
  { title: "FAQ & Comparisons", section: "Guides", description: "Monorepos vs private npm vs DIY rsync vs git submodule vs git subtree vs vendir vs Copybara vs Graft.", href: "/docs/faq" },
  { title: "CLI Reference", section: "Reference", description: "Every subcommand (add, pull, push, reconcile, status, check, doctor, watch, link, cache, remove), flags, --json, and exit codes 0/1/2/3.", href: "/docs/reference/cli" },
  { title: "JS / TypeScript API", section: "Reference", description: "Zero-dependency ESM library and strict TypeScript declarations: addMount, pullMount, pushMount, reconcileMounts, formatPrUrl, normalizeRepoKey.", href: "/docs/reference/api" },
  { title: "Manifest & Config", section: "Reference", description: "graft.json lockfile schema, ~/.config/graft/links.json, .graft.local.json, and environment variables.", href: "/docs/reference/manifest" },
  { title: "Agent Skill (SKILL.md)", section: "Reference", description: "Drop-in agent instructions for Claude Code, Codex, Cursor, Windsurf, and Antigravity.", href: "/docs/skill" },
  { title: "Raw /llms.txt (for Agents)", section: "Machine-Readable", description: "Concise LLM integration playbook and command reference.", href: "/llms.txt", external: true },
  { title: "Raw /skill.md (for Agents)", section: "Machine-Readable", description: "Direct Markdown skill file for coding agents.", href: "/skill.md", external: true },
];

export function DocsSearchTrigger() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (open) {
      window.setTimeout(() => inputRef.current?.focus(), 20);
    } else {
      setQuery("");
    }
  }, [open]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SEARCH_INDEX.slice(0, 8);
    return SEARCH_INDEX.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.section.toLowerCase().includes(q),
    ).slice(0, 10);
  }, [query]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search documentation"
        className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface)] px-3 text-sm text-[var(--ink-muted)] transition-colors hover:border-[var(--hairline-strong)] hover:text-[var(--ink)]"
      >
        <svg className="h-4 w-4 opacity-75" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <span className="hidden md:inline">Search</span>
        <kbd className="hidden font-mono text-sm text-[var(--ink-dim)] sm:inline">⌘K</kbd>
      </button>

      {open &&
        mounted &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-20 backdrop-blur-sm"
            onClick={() => setOpen(false)}
          >
            <div
              className="panel-enter w-full max-w-xl overflow-hidden rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface)] shadow-2xl shadow-black/25"
              role="dialog"
              aria-modal="true"
              aria-label="Search documentation"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-3 border-b border-[var(--hairline)] px-4 py-3.5">
                <svg className="h-4 w-4 text-[var(--ink-dim)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search docs, CLI, forges, API…"
                  className="w-full bg-transparent text-base text-[var(--ink)] outline-none placeholder:text-[var(--ink-dim)]"
                />
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="cursor-pointer rounded-lg border border-[var(--hairline)] px-2.5 py-1 font-mono text-sm text-[var(--ink-dim)] hover:text-[var(--ink)]"
                >
                  Esc
                </button>
              </div>
              <div className="max-h-[420px] overflow-y-auto p-2">
                {results.length === 0 ? (
                  <div className="px-4 py-8 text-center text-sm text-[var(--ink-dim)]">
                    <div>No results for &ldquo;{query}&rdquo;.</div>
                    <div className="mt-3 flex flex-wrap justify-center gap-2 text-sm">
                      {["quickstart", "gitlab", "reconcile", "fork", "proxy", "security"].map((term) => (
                        <button
                          key={term}
                          type="button"
                          onClick={() => setQuery(term)}
                          className="cursor-pointer rounded-lg border border-[var(--hairline)] bg-[var(--surface-elevated)] px-2.5 py-1 font-mono text-[var(--ink-muted)] hover:text-[var(--ink)]"
                        >
                          {term}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  results.map((item) =>
                    item.external ? (
                      <a
                        key={item.href}
                        href={assetPath(item.href)}
                        onClick={() => setOpen(false)}
                        className="flex flex-col rounded-lg px-3.5 py-2.5 no-underline transition-colors hover:bg-[var(--surface-elevated)]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-base font-medium text-[var(--ink)]">{item.title}</span>
                          <span className="font-mono text-sm text-[var(--ink-dim)]">{item.section}</span>
                        </div>
                        <span className="mt-0.5 line-clamp-1 text-sm text-[var(--ink-muted)]">
                          {item.description}
                        </span>
                      </a>
                    ) : (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={() => setOpen(false)}
                        className="flex flex-col rounded-lg px-3.5 py-2.5 no-underline transition-colors hover:bg-[var(--surface-elevated)]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-base font-medium text-[var(--ink)]">{item.title}</span>
                          <span className="font-mono text-sm text-[var(--ink-dim)]">{item.section}</span>
                        </div>
                        <span className="mt-0.5 line-clamp-1 text-sm text-[var(--ink-muted)]">
                          {item.description}
                        </span>
                      </Link>
                    ),
                  )
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
