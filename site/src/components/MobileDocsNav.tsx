"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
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
  const menuId = useId();
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        btnRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  return (
    <div data-mobile-docs-nav className="mb-6 lg:hidden">
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={menuId}
        className="surface-panel flex w-full cursor-pointer items-center justify-between rounded-xl px-4 py-3 text-left text-sm font-medium text-[var(--ink)]"
      >
        <span className="flex items-center gap-2 truncate">
          <span className="font-mono text-[var(--accent-ink)]">Docs</span>
          <span className="text-[var(--ink-dim)]">/</span>
          <span className="truncate">{currentTitle}</span>
        </span>
        <span className="ml-2 shrink-0 font-mono text-[var(--ink-muted)]" aria-hidden="true">
          {open ? "✕" : "☰"}
        </span>
      </button>

      {open && (
        <nav
          id={menuId}
          aria-label="Mobile documentation navigation"
          className="panel-enter surface-panel mt-2 max-h-[60vh] space-y-5 overflow-y-auto rounded-xl p-4"
        >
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
                        aria-current={active ? "page" : undefined}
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
        </nav>
      )}
    </div>
  );
}
