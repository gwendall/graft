"use client";

import Link from "next/link";
import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";

export interface HighlightedWorkflowTab {
  id: string;
  label: string;
  subtitle: string;
  docsHref: string;
  code: string;
  highlightedHtml: string;
}

export function WorkflowTabs({ tabs }: { tabs: HighlightedWorkflowTab[] }) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? "cli");
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {tabs.map((tab) => {
          const isActive = tab.id === active.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveId(tab.id)}
              className={`cursor-pointer rounded-lg border px-4 py-2 text-sm font-medium transition-colors ${
                isActive
                  ? "border-emerald-400/40 bg-emerald-400/14 text-emerald-200"
                  : "border-[var(--hairline)] bg-[var(--surface)] text-[var(--ink-muted)] hover:border-[var(--hairline-strong)] hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div className="surface-panel overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--surface-elevated)] px-4 py-3">
          <span className="font-mono text-sm text-[var(--ink-muted)]">{active.subtitle}</span>
          <div className="flex items-center gap-3">
            <Link
              href={active.docsHref}
              className="text-sm font-medium text-emerald-300 no-underline hover:text-emerald-200"
            >
              Read docs →
            </Link>
            <CopyTextButton text={active.code} />
          </div>
        </div>
        <div
          className="code-surface overflow-x-auto bg-[#060a09] p-5"
          dangerouslySetInnerHTML={{ __html: active.highlightedHtml }}
        />
      </div>
    </div>
  );
}
