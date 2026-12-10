"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
  const router = useRouter();
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<(HTMLAnchorElement | null)[]>([]);

  useEffect(() => {
    setMounted(true);
  }, []);

  const closeModal = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) {
      window.setTimeout(() => triggerRef.current?.focus(), 0);
    }
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => {
          if (prev) {
            window.setTimeout(() => triggerRef.current?.focus(), 0);
          }
          return !prev;
        });
      } else if (e.key === "Escape" && open) {
        e.preventDefault();
        closeModal(true);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeModal]);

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

  // Reset active selection to the first option whenever modal opens or query changes
  useEffect(() => {
    if (open) {
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    } else {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // Keep active option visible inside the scrollable listbox
  useEffect(() => {
    if (!open) return;
    const el = optionRefs.current[activeIndex];
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  const navigateTo = useCallback(
    (item: SearchEntry) => {
      closeModal(false);
      if (item.external) {
        window.location.assign(assetPath(item.href));
      } else {
        router.push(item.href);
      }
    },
    [closeModal, router],
  );

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (results.length === 0) return;

    if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "n")) {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % results.length);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "p")) {
      e.preventDefault();
      setActiveIndex((i) => (i - 1 + results.length) % results.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveIndex(results.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = results[activeIndex] ?? results[0];
      if (target) navigateTo(target);
    }
  }

  function onDialogKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !dialogRef.current) return;
    const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
      'input, button, a[href], [tabindex]:not([tabindex="-1"])',
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const activeOptionId = results[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Search documentation"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface)] px-3 text-sm text-[var(--ink-muted)] transition-colors hover:border-[var(--hairline-strong)] hover:text-[var(--ink)]"
      >
        <svg className="h-4 w-4 opacity-75" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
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
            onClick={() => closeModal(true)}
          >
            <div
              ref={dialogRef}
              onKeyDown={onDialogKeyDown}
              className="panel-enter w-full max-w-xl overflow-hidden rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface)] shadow-2xl shadow-black/25"
              role="dialog"
              aria-modal="true"
              aria-label="Search documentation"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-3 border-b border-[var(--hairline)] px-4 py-3.5">
                <svg className="h-4 w-4 text-[var(--ink-dim)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  ref={inputRef}
                  type="text"
                  role="combobox"
                  aria-expanded="true"
                  aria-autocomplete="list"
                  aria-controls={listboxId}
                  aria-activedescendant={activeOptionId}
                  aria-label="Search documentation"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={onInputKeyDown}
                  placeholder="Search docs, CLI, forges, API…"
                  className="w-full bg-transparent text-base text-[var(--ink)] outline-none placeholder:text-[var(--ink-dim)]"
                />
                <button
                  type="button"
                  onClick={() => closeModal(true)}
                  aria-label="Close search"
                  className="cursor-pointer rounded-lg border border-[var(--hairline)] px-2.5 py-1 font-mono text-sm text-[var(--ink-dim)] hover:text-[var(--ink)]"
                >
                  Esc
                </button>
              </div>

              <div
                id={listboxId}
                role="listbox"
                aria-label="Search results"
                className="max-h-[380px] overflow-y-auto p-2"
              >
                {results.length === 0 ? (
                  <div className="px-4 py-8 text-center text-sm text-[var(--ink-dim)]" role="status">
                    <div>No results for &ldquo;{query}&rdquo;.</div>
                    <div className="mt-3 flex flex-wrap justify-center gap-2 text-sm">
                      {["quickstart", "gitlab", "reconcile", "fork", "proxy", "security"].map((term) => (
                        <button
                          key={term}
                          type="button"
                          onClick={() => {
                            setQuery(term);
                            inputRef.current?.focus();
                          }}
                          className="cursor-pointer rounded-lg border border-[var(--hairline)] bg-[var(--surface-elevated)] px-2.5 py-1 font-mono text-[var(--ink-muted)] hover:text-[var(--ink)]"
                        >
                          {term}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  results.map((item, idx) => {
                    const isActive = idx === activeIndex;
                    const optId = `${listboxId}-opt-${idx}`;
                    const cls = `flex flex-col rounded-lg px-3.5 py-2.5 no-underline transition-colors ${
                      isActive
                        ? "bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "hover:bg-[var(--surface-elevated)]"
                    }`;

                    const inner = (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-base font-medium ${isActive ? "text-[var(--accent-ink)]" : "text-[var(--ink)]"}`}>
                            {item.title}
                          </span>
                          <span className="flex shrink-0 items-center gap-2 font-mono text-sm text-[var(--ink-dim)]">
                            <span>{item.section}</span>
                            {isActive && <span aria-hidden="true" className="text-[var(--accent-ink)]">↵</span>}
                          </span>
                        </div>
                        <span className="mt-0.5 line-clamp-1 text-sm text-[var(--ink-muted)]">
                          {item.description}
                        </span>
                      </>
                    );

                    return item.external ? (
                      <a
                        key={item.href}
                        ref={(el) => {
                          optionRefs.current[idx] = el;
                        }}
                        id={optId}
                        role="option"
                        aria-selected={isActive}
                        tabIndex={-1}
                        href={assetPath(item.href)}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => closeModal(false)}
                        className={cls}
                      >
                        {inner}
                      </a>
                    ) : (
                      <Link
                        key={item.href}
                        ref={(el) => {
                          optionRefs.current[idx] = el;
                        }}
                        id={optId}
                        role="option"
                        aria-selected={isActive}
                        tabIndex={-1}
                        href={item.href}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => closeModal(false)}
                        className={cls}
                      >
                        {inner}
                      </Link>
                    );
                  })
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline)] bg-[var(--surface-elevated)] px-4 py-2.5 font-mono text-sm text-[var(--ink-dim)]">
                <span>↑↓ navigate · ↵ open · Esc close</span>
                <span>{results.length} result{results.length === 1 ? "" : "s"}</span>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
