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
        className="glass-panel flex w-full cursor-pointer items-center justify-between rounded-xl px-3.5 py-2.5 text-left text-[13.5px] font-medium text-white"
      >
        <span className="flex items-center gap-2 truncate">
          <span className="font-mono text-[11px] uppercase tracking-wider text-emerald-400">Menu</span>
          <span className="text-[var(--ink-dim)]">/</span>
          <span className="truncate">{currentTitle}</span>
        </span>
        <span className="ml-2 shrink-0 font-mono text-[12px] text-[var(--ink-muted)]">
          {open ? "✕" : "☰"}
        </span>
      </button>

      {open && (
        <div className="panel-enter glass-panel mt-2 max-h-[60vh] space-y-4 overflow-y-auto rounded-xl p-4">
          {sections.map((section) => (
            <div key={section.title}>
              <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--ink-dim)]">
                {section.title}
              </div>
              <ul className="m-0 list-none space-y-0.5 p-0">
                {section.items.map((item) => {
                  const active = item.href === currentHref;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        onClick={() => setOpen(false)}
                        className={`block rounded-lg px-2.5 py-1.5 text-[13.5px] no-underline transition ${
                          active
                            ? "bg-emerald-400/14 font-semibold text-emerald-300"
                            : "text-[var(--ink-muted)] hover:bg-white/5 hover:text-white"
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
