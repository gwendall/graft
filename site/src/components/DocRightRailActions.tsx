"use client";

import { useState } from "react";
import { assetPath } from "@/lib/paths";

export function DocRightRailActions({
  sourcePath,
  rawMarkdown,
}: {
  sourcePath: string;
  rawMarkdown: string;
}) {
  const [copied, setCopied] = useState(false);

  function copyMd() {
    navigator.clipboard?.writeText(rawMarkdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  function scrollTop() {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <div className="mt-6 space-y-2 border-t border-[var(--hairline)] pt-5 text-[12.5px] text-[var(--ink-muted)]">
      <a
        href={`https://github.com/gwendall/graft/blob/main/${sourcePath}`}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-2 no-underline transition hover:text-white"
      >
        <span className="opacity-70">↗</span>
        <span>Edit on GitHub</span>
      </a>
      <button
        type="button"
        onClick={scrollTop}
        className="flex cursor-pointer items-center gap-2 text-left transition hover:text-white"
      >
        <span className="opacity-70">↑</span>
        <span>Scroll to top</span>
      </button>
      <button
        type="button"
        onClick={copyMd}
        className={`flex cursor-pointer items-center gap-2 text-left transition ${
          copied ? "text-emerald-300" : "hover:text-white"
        }`}
      >
        <span className="opacity-70">{copied ? "✓" : "⧉"}</span>
        <span>{copied ? "Copied Markdown" : "Copy as Markdown"}</span>
      </button>
      <a
        href={assetPath("/llms.txt")}
        className="flex items-center gap-2 font-mono text-[11.5px] no-underline transition hover:text-white"
      >
        <span className="opacity-70">⚡</span>
        <span>Agent /llms.txt</span>
      </a>
      <a
        href={assetPath("/skill.md")}
        className="flex items-center gap-2 font-mono text-[11.5px] no-underline transition hover:text-white"
      >
        <span className="opacity-70">✦</span>
        <span>Agent /skill.md</span>
      </a>
    </div>
  );
}
