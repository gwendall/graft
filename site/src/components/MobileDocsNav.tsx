"use client";

import Link from "next/link";
import { useState } from "react";
import type { DocSection } from "@/lib/docs";

export function MobileDocsNav({
  sections,
  currentHref,
  currentTitle,
}: {
  sections: DocSection[];
  currentHref: string;
  currentTitle: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div data-mobile-docs-nav className="mb-6 lg:hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="surface-panel flex w-full cursor-pointer items-center justify-between rounded-xl px-4 py-3 text-left text-sm font-medium text-[var(--ink)]"
      >
        <span className="flex items-center gap-2 truncate">
          <span className="font-mono text-[var(--accent-ink)]">Docs</span>
          <span className="text-[var(--ink-dim)]">/</span>
          <span className="truncate">{currentTitle}</span>
        </span>
        <span className="ml-2 shrink-0 font-mono text-[var(--ink-muted)]">
          {open ? "✕" : "☰"}
        </span>
      </button>

      {open && (
        <div className="panel-enter surface-panel mt-2 max-h-[60vh] space-y-5 overflow-y-auto rounded-xl p-4">
          {sections.map((section) => (
            <div key={section.title}>
              <div className="mb-2 text-sm font-semibold text-[var(--ink-dim)]">
                {section.title}
              </div>
              <ul className="m-0 list-none space-y-1 p-0">
                {section.items.map((item) => {
                  const active = item.href === currentHref;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        onClick={() => setOpen(false)}
                        className={`block rounded-lg px-3 py-1.5 text-sm no-underline transition-colors ${
                          active
                            ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent-ink)]"
                            : "text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)]"
                        }`}
                      >
                        {item.title}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
