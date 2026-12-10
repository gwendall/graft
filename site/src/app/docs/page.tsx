import Link from "next/link";
import { Navbar } from "@/components/Navbar";
import { DOC_SECTIONS } from "@/lib/docs";
import { assetPath } from "@/lib/paths";

export const metadata = {
  title: "Documentation | Graft",
  description:
    "Guides, multi-forge setup, security model, CLI reference, and TypeScript API for graft-sync.",
};

export default function DocsIndexPage() {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      <Navbar active="docs" />

      <main id="main-content" tabIndex={-1} className="mx-auto max-w-5xl px-5 py-16 outline-none sm:px-6 sm:py-20">
        <div className="mb-14">
          <h1 className="m-0 text-4xl font-bold tracking-tight text-[var(--ink)]">
            Documentation
          </h1>
          <p className="mt-3 max-w-2xl text-base leading-relaxed text-[var(--ink-muted)]">
            Guides, multi-forge setup, CLI reference, and TypeScript API. Or hand{" "}
            <code className="font-mono text-sm text-[var(--ink)]">/llms.txt</code> directly to your AI coding agent.
          </p>

          <div className="mt-6 flex flex-wrap gap-2.5 text-sm">
            <a
              href={assetPath("/llms.txt")}
              className="rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-1.5 font-mono text-[var(--accent-ink)] no-underline transition-colors hover:opacity-85"
            >
              /llms.txt
            </a>
            <a
              href={assetPath("/skill.md")}
              className="rounded-lg border border-[var(--hairline)] bg-[var(--surface)] px-3.5 py-1.5 font-mono text-[var(--ink)] no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              /skill.md
            </a>
            <a
              href={assetPath("/agents.md")}
              className="rounded-lg border border-[var(--hairline)] bg-[var(--surface)] px-3.5 py-1.5 font-mono text-[var(--ink)] no-underline transition-colors hover:bg-[var(--surface-elevated)]"
            >
              /agents.md
            </a>
          </div>
        </div>

        <div className="space-y-14">
          {DOC_SECTIONS.map((section) => (
            <section key={section.title}>
              <h2 className="mb-5 font-mono text-sm font-semibold text-[var(--ink-dim)]">
                {section.title}
              </h2>
              <div className="grid gap-4 sm:grid-cols-2">
                {section.items.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="surface-panel group rounded-xl p-5 no-underline transition-colors hover:border-[var(--hairline-strong)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="m-0 text-base font-semibold text-[var(--ink)] transition-colors group-hover:text-[var(--accent-ink)]">
                        {item.title}
                      </h3>
                      <span className="text-sm text-[var(--ink-dim)] transition-colors group-hover:text-[var(--accent-ink)]">
                        →
                      </span>
                    </div>
                    <p className="mt-2 mb-0 text-sm leading-relaxed text-[var(--ink-muted)]">
                      {item.description}
                    </p>
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
      </main>
    </div>
  );
}
