"use client";

import { useEffect } from "react";

export function DocCodeCopy() {
  useEffect(() => {
    const buttons = document.querySelectorAll<HTMLButtonElement>(".doc-copy-btn");
    const handlers = new Map<HTMLButtonElement, () => void>();

    buttons.forEach((btn) => {
      const onClick = () => {
        const block = btn.closest(".doc-code-frame");
        const codeEl = block?.querySelector("pre code");
        const text = codeEl?.textContent ?? "";
        if (!text) return;
        navigator.clipboard?.writeText(text);
        const orig = btn.dataset.label ?? "Copy";
        btn.textContent = "Copied";
        btn.setAttribute("data-copied", "true");
        window.setTimeout(() => {
          btn.textContent = orig;
          btn.removeAttribute("data-copied");
        }, 1600);
      };
      handlers.set(btn, onClick);
      btn.addEventListener("click", onClick);
    });

    return () => {
      handlers.forEach((fn, btn) => btn.removeEventListener("click", fn));
    };
  }, []);

  return null;
}
