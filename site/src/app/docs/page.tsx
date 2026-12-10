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

      <main className="mx-auto max-w-5xl px-5 py-14 sm:px-6">
        <div className="mb-10">
          <div className="font-mono text-[11.5px] font-semibold uppercase tracking-[0.14em] text-emerald-400">
            Documentation
          </div>
          <h1 className="mt-2 text-3xl font-bold tracking-tight text-white sm:text-4xl">
            Everything you need to sync code across Git repos.
          </h1>
          <p className="mt-3 max-w-2xl text-[15.5px] leading-relaxed text-[var(--ink-muted)]">
            Start with the 2-minute quickstart, explore multi-forge &amp; proxy configurations, or
            hand <code className="font-mono text-emerald-300">/llms.txt</code> directly to your AI coding agent.
          </p>

          <div className="mt-5 flex flex-wrap gap-2.5 text-[12.5px]">
            <a
              href={assetPath("/llms.txt")}
              className="rounded-full border border-emerald-400/30 bg-emerald-400/10 px-3.5 py-1.5 font-mono text-emerald-200 no-underline transition hover:bg-emerald-400/18"
            >
              /llms.txt
            </a>
            <a
              href={assetPath("/skill.md")}
              className="rounded-full border border-white/12 bg-white/5 px-3.5 py-1.5 font-mono text-white no-underline transition hover:bg-white/10"
            >
              /skill.md
            </a>
            <a
              href={assetPath("/agents.md")}
              className="rounded-full border border-white/12 bg-white/5 px-3.5 py-1.5 font-mono text-white no-underline transition hover:bg-white/10"
            >
              /agents.md
            </a>
          </div>
        </div>

        <div className="space-y-12">
          {DOC_SECTIONS.map((section) => (
            <section key={section.title}>
              <h2 className="mb-4 font-mono text-[12px] font-semibold uppercase tracking-[0.14em] text-[var(--ink-dim)]">
                {section.title}
              </h2>
              <div className="grid gap-4 sm:grid-cols-2">
                {section.items.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="glass-panel group rounded-2xl p-5 no-underline transition hover:border-emerald-400/35"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="m-0 text-[16px] font-semibold text-white transition group-hover:text-emerald-300">
                        {item.title}
                      </h3>
                      <span className="text-[var(--ink-dim)] transition group-hover:translate-x-0.5 group-hover:text-emerald-300">
                        →
                      </span>
                    </div>
                    <p className="mt-2 mb-0 text-[13.5px] leading-relaxed text-[var(--ink-muted)]">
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
