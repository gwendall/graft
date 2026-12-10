"use client";

import { useState } from "react";
import { CopyTextButton } from "@/components/CopyTextButton";
import { handleTablistKeyDown } from "@/lib/keyboard";
import { assetPath } from "@/lib/paths";

export interface HighlightedInstallTab {
  id: string;
  label: string;
  cmd: string;
  highlightedHtml: string;
}

export interface HighlightedSimStep {
  id: string;
  stepNum: string;
  label: string;
  command: string;
  commandHtml: string;
  statusTag: string;
  statusTone: "emerald" | "amber" | "teal";
  summary: string;
  upstreamMeta: string;
  consumerMeta: string;
  upstreamHtml: string;
  consumerHtml: string;
  terminalLines: { text: string; tone?: "dim" | "emerald" | "amber" | "teal" | "white" }[];
}

export function InstallSwitcher({ tabs }: { tabs: HighlightedInstallTab[] }) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? "npx");
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  return (
    <div className="mx-auto max-w-2xl">
      {/* Unified segmented control */}
      <div
        role="tablist"
        aria-label="Install method"
        className="mb-3 inline-flex flex-wrap items-center rounded-lg border border-[var(--hairline)] bg-[var(--surface-elevated)] p-1"
      >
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
              onKeyDown={(e) => handleTablistKeyDown(e, idx, tabs.length, (next) => setActiveId(tabs[next].id))}
              className={`cursor-pointer rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors ${
                isActive
                  ? "bg-[var(--surface)] text-[var(--ink)] shadow-sm"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Crisp dark command bar */}
      <div className="dark-surface flex items-center justify-between gap-3 rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] px-4 py-3 text-left text-[#e6edf3]">
        <div className="no-scrollbar flex min-w-0 items-center gap-2.5 overflow-x-auto overflow-y-hidden">
          <span className="select-none font-mono text-sm text-emerald-400">$</span>
          <div
            className="install-code-surface min-w-0 whitespace-nowrap"
            dangerouslySetInnerHTML={{ __html: active.highlightedHtml }}
          />
        </div>
        <CopyTextButton text={active.cmd} tone="dark" className="shrink-0" />
      </div>
    </div>
  );
}

export function SyncSurfaceShowcase({
  steps,
  jsonStatusRaw,
  jsonStatusHtml,
  jsonStatusCmdHtml,
  jsonReconcileRaw,
  jsonReconcileHtml,
  jsonReconcileCmdHtml,
}: {
  steps: HighlightedSimStep[];
  jsonStatusRaw: string;
  jsonStatusHtml: string;
  jsonStatusCmdHtml: string;
  jsonReconcileRaw: string;
  jsonReconcileHtml: string;
  jsonReconcileCmdHtml: string;
}) {
  const [surface, setSurface] = useState<"simulator" | "gif" | "json">("simulator");
  const [stepIdx, setStepIdx] = useState(0);
  const [gifTab, setGifTab] = useState<"workflow" | "reconcile">("workflow");

  const step = steps[stepIdx] ?? steps[0];

  const statusToneClass =
    step.statusTone === "emerald"
      ? "text-emerald-400"
      : step.statusTone === "amber"
        ? "text-amber-400"
        : "text-teal-300";

  return (
    <div className="mx-auto max-w-5xl text-left">
      {/* Real underline tabs */}
      <div
        role="tablist"
        aria-label="Demo view"
        className="mb-6 flex items-center justify-center gap-6 border-b border-[var(--hairline)]"
      >
        {[
          { id: "simulator" as const, label: "Interactive Simulator" },
          { id: "gif" as const, label: "CLI Recording" },
          { id: "json" as const, label: "JSON Contract" },
        ].map((tab, idx, list) => {
          const active = surface === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setSurface(tab.id)}
              onKeyDown={(e) => handleTablistKeyDown(e, idx, list.length, (next) => setSurface(list[next].id))}
              className={`-mb-px cursor-pointer border-b-2 pb-3 text-sm font-medium transition-colors ${
                active
                  ? "border-[var(--accent)] text-[var(--ink)]"
                  : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Surface 1: Shiki-Highlighted 5-Step Simulator + Terminal */}
      {surface === "simulator" && (
        <div className="panel-enter dark-surface overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[#e6edf3]">
          {/* Stepper Underline Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[var(--code-header)] px-4">
            <div role="tablist" aria-label="Workflow steps" className="no-scrollbar flex items-center gap-1 overflow-x-auto overflow-y-hidden">
              {steps.map((s, idx) => {
                const active = idx === stepIdx;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    onClick={() => setStepIdx(idx)}
                    onKeyDown={(e) => handleTablistKeyDown(e, idx, steps.length, setStepIdx)}
                    className={`flex cursor-pointer items-center gap-1.5 border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap transition-colors ${
                      active
                        ? "border-emerald-400 text-white"
                        : "border-transparent text-[#9ca3af] hover:text-white"
                    }`}
                  >
                    <span className="font-mono opacity-55">{s.stepNum}</span>
                    <span>{s.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1.5 py-2">
              <button
                type="button"
                onClick={() => setStepIdx((i) => (i > 0 ? i - 1 : steps.length - 1))}
                className="cursor-pointer rounded-md border border-white/12 bg-white/5 px-2.5 py-1 text-sm text-[#cbd5e1] transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Previous step"
              >
                ←
              </button>
              <button
                type="button"
                onClick={() => setStepIdx((i) => (i + 1) % steps.length)}
                className="cursor-pointer rounded-md border border-white/15 bg-white/10 px-3 py-1 text-sm font-medium text-white transition-colors hover:bg-white/15"
                aria-label="Next step"
              >
                Next →
              </button>
            </div>
          </div>

          {/* Concise Step Summary */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 bg-[#131518] px-5 py-3.5">
            <p className="m-0 max-w-3xl text-sm leading-relaxed text-[#d4d4d8]">{step.summary}</p>
            <span className={`shrink-0 font-mono text-sm font-medium ${statusToneClass}`}>
              {step.statusTag}
            </span>
          </div>

          {/* Side-by-side Shiki-Highlighted Source Code */}
          <div className="grid divide-y divide-white/10 md:grid-cols-2 md:divide-x md:divide-y-0">
            <div className="min-w-0 p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-2.5 font-mono text-sm">
                <span className="font-semibold text-white">acme/design-system</span>
                <span className="text-[#9ca3af]">{step.upstreamMeta}</span>
              </div>
              <div
                className="code-surface dark-surface overflow-x-auto overflow-y-hidden"
                dangerouslySetInnerHTML={{ __html: step.upstreamHtml }}
              />
            </div>

            <div className="min-w-0 p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-white/8 pb-2.5 font-mono text-sm">
                <span className="font-semibold text-white">acme/mobile-app</span>
                <span className="text-emerald-400">{step.consumerMeta}</span>
              </div>
              <div
                className="code-surface dark-surface overflow-x-auto overflow-y-hidden"
                dangerouslySetInnerHTML={{ __html: step.consumerHtml }}
              />
            </div>
          </div>

          {/* Distinct Terminal Session */}
          <div className="border-t border-white/12 bg-[#08090b] px-5 py-4">
            <div className="mb-3 flex items-center justify-between gap-2 border-b border-white/8 pb-2.5">
              <div className="flex items-center gap-2 font-mono text-sm text-[#9ca3af]">
                <span className="text-emerald-400">~/code/mobile-app</span>
                <span>zsh</span>
              </div>
              <CopyTextButton text={step.command} label="Copy command" tone="dark" />
            </div>
            <div className="dark-surface space-y-1.5 overflow-x-auto overflow-y-hidden font-mono text-sm leading-relaxed">
              <div className="flex items-start gap-2 whitespace-pre">
                <span className="select-none text-emerald-400">$</span>
                <div
                  className="install-code-surface min-w-0"
                  dangerouslySetInnerHTML={{ __html: step.commandHtml }}
                />
              </div>
              {step.terminalLines.slice(1).map((line, i) => {
                const toneClass =
                  line.tone === "emerald"
                    ? "text-emerald-400"
                    : line.tone === "amber"
                      ? "text-amber-300"
                      : line.tone === "teal"
                        ? "text-teal-300"
                        : line.tone === "dim"
                          ? "text-[#8b949e]"
                          : "font-medium text-white";
                return (
                  <div key={i} className={`whitespace-pre ${toneClass}`}>
                    {line.text}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Surface 2: Real Recorded CLI GIFs */}
      {surface === "gif" && (
        <div className="panel-enter dark-surface overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[#e6edf3]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[var(--code-header)] px-4">
            <div role="tablist" aria-label="Recording selection" className="flex items-center gap-4">
              <button
                type="button"
                role="tab"
                aria-selected={gifTab === "workflow"}
                tabIndex={gifTab === "workflow" ? 0 : -1}
                onClick={() => setGifTab("workflow")}
                onKeyDown={(e) =>
                  handleTablistKeyDown(e, 0, 2, (next) => setGifTab(next === 0 ? "workflow" : "reconcile"))
                }
                className={`-mb-px cursor-pointer border-b-2 py-3 text-sm font-medium transition-colors ${
                  gifTab === "workflow"
                    ? "border-emerald-400 text-white"
                    : "border-transparent text-[#9ca3af] hover:text-white"
                }`}
              >
                Core Workflow (add → pull → push)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={gifTab === "reconcile"}
                tabIndex={gifTab === "reconcile" ? 0 : -1}
                onClick={() => setGifTab("reconcile")}
                onKeyDown={(e) =>
                  handleTablistKeyDown(e, 1, 2, (next) => setGifTab(next === 0 ? "workflow" : "reconcile"))
                }
                className={`-mb-px cursor-pointer border-b-2 py-3 text-sm font-medium transition-colors ${
                  gifTab === "reconcile"
                    ? "border-emerald-400 text-white"
                    : "border-transparent text-[#9ca3af] hover:text-white"
                }`}
              >
                CI Reconcile (--verify gate)
              </button>
            </div>
            <span className="py-2 font-mono text-sm text-[#9ca3af]">Live terminal capture</span>
          </div>
          <div className="bg-[#090a0c] p-4 sm:p-6">
            <img
              src={assetPath(gifTab === "workflow" ? "/media/demo-workflow.gif" : "/media/demo-reconcile.gif")}
              alt={
                gifTab === "workflow"
                  ? "graft add with --fork, status, 3-way merge pull, and worktree-isolated PR push"
                  : "graft reconcile with --verify blocking broken push and staying idempotent"
              }
              className="mx-auto w-full max-w-[860px] rounded-lg"
            />
          </div>
        </div>
      )}

      {/* Surface 3: Headless JSON Contract */}
      {surface === "json" && (
        <div className="panel-enter grid gap-6 md:grid-cols-2">
          <div className="dark-surface min-w-0 overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[#e6edf3]">
            <div className="flex items-center justify-between gap-3 border-b border-white/10 bg-[var(--code-header)] px-4 py-3">
              <div className="no-scrollbar flex min-w-0 items-center gap-2 overflow-x-auto overflow-y-hidden font-mono text-sm">
                <span className="select-none text-emerald-400">$</span>
                <div
                  className="install-code-surface min-w-0 whitespace-nowrap"
                  dangerouslySetInnerHTML={{ __html: jsonStatusCmdHtml }}
                />
              </div>
              <CopyTextButton text={jsonStatusRaw} tone="dark" className="shrink-0" />
            </div>
            <div
              className="code-surface dark-surface overflow-x-auto overflow-y-hidden p-5"
              dangerouslySetInnerHTML={{ __html: jsonStatusHtml }}
            />
          </div>

          <div className="dark-surface min-w-0 overflow-hidden rounded-xl border border-[var(--code-border)] bg-[var(--code-bg)] text-[#e6edf3]">
            <div className="flex items-center justify-between gap-3 border-b border-white/10 bg-[var(--code-header)] px-4 py-3">
              <div className="no-scrollbar flex min-w-0 items-center gap-2 overflow-x-auto overflow-y-hidden font-mono text-sm">
                <span className="select-none text-emerald-400">$</span>
                <div
                  className="install-code-surface min-w-0 whitespace-nowrap"
                  dangerouslySetInnerHTML={{ __html: jsonReconcileCmdHtml }}
                />
              </div>
              <CopyTextButton text={jsonReconcileRaw} tone="dark" className="shrink-0" />
            </div>
            <div
              className="code-surface dark-surface overflow-x-auto overflow-y-hidden p-5"
              dangerouslySetInnerHTML={{ __html: jsonReconcileHtml }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
