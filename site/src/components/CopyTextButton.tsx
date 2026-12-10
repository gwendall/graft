"use client";

import { useState } from "react";

export function CopyTextButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  tone = "dark",
  className = "",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  tone?: "dark" | "surface";
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  function onCopy() {
    navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  const idleClass =
    tone === "dark"
      ? "border-white/15 bg-white/5 text-[#d4d4d8] hover:border-white/25 hover:bg-white/10 hover:text-white"
      : "border-[var(--hairline)] bg-[var(--surface)] text-[var(--ink-muted)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink)]";

  return (
    <button
      type="button"
      onClick={onCopy}
      aria-live="polite"
      className={`cursor-pointer rounded-lg border px-3 py-1 text-sm font-medium transition-colors ${
        copied
          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-400"
          : idleClass
      } ${className}`}
    >
      {copied ? `✓ ${copiedLabel}` : label}
    </button>
  );
}
