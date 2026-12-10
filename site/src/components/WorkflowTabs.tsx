"use client";

import Link from "next/link";
import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";
import { handleTablistKeyDown } from "@/lib/keyboard";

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
    <div className="dark-surface overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[#e6edf3]">
      {/* Real integrated underline tab bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[var(--code-header)] px-4">
        <div role="tablist" aria-label="Workflow examples" className="no-scrollbar flex items-center gap-1 overflow-x-auto overflow-y-hidden">
          {tabs.map((tab, idx) => {
            const isActive = tab.id === active.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => setActiveId(tab.id)}
                onKeyDown={(e) =>
                  handleTablistKeyDown(e, idx, tabs.length, (next) => setActiveId(tabs[next].id))
                }
                className={`cursor-pointer border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap transition-colors ${
                  isActive
                    ? "border-emerald-400 text-white"
                    : "border-transparent text-[#9ca3af] hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-3 py-2">
          <Link
            href={active.docsHref}
            className="text-sm font-medium text-emerald-400 no-underline hover:text-emerald-300"
          >
            Docs →
          </Link>
          <CopyTextButton text={active.code} tone="dark" />
        </div>
      </div>

      <div className="border-b border-white/8 bg-[#131518] px-5 py-2.5 font-mono text-sm text-[#a1a1aa]">
        {active.subtitle}
      </div>

      <div
        className="code-surface dark-surface overflow-x-auto overflow-y-hidden p-5"
        dangerouslySetInnerHTML={{ __html: active.highlightedHtml }}
      />
    </div>
  );
}
