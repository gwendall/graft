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
              className={`cursor-pointer rounded-full border px-4 py-1.5 text-[13px] font-medium transition ${
                isActive
                  ? "border-emerald-400/40 bg-emerald-400/14 text-emerald-200"
                  : "border-white/10 bg-white/[0.03] text-[var(--ink-muted)] hover:border-white/20 hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div className="glass-panel overflow-hidden rounded-2xl shadow-2xl shadow-black/50">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-white/[0.02] px-4 py-3">
          <span className="font-mono text-[12px] text-[var(--ink-muted)]">{active.subtitle}</span>
          <div className="flex items-center gap-2.5">
            <Link
              href={active.docsHref}
              className="text-[12px] font-medium text-emerald-300 no-underline hover:text-emerald-200"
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
