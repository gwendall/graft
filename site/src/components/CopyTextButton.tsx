"use client";

import { useState } from "react";

export function CopyTextButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  className = "",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  function onCopy() {
    navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <button
      type="button"
      onClick={onCopy}
      className={`cursor-pointer rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${
        copied
          ? "border-emerald-400/40 bg-emerald-400/15 text-emerald-300"
          : "border-[var(--hairline)] bg-white/[0.04] text-[var(--ink-muted)] hover:border-[var(--hairline-strong)] hover:bg-white/10 hover:text-white"
      } ${className}`}
    >
      {copied ? `✓ ${copiedLabel}` : label}
    </button>
  );
}
