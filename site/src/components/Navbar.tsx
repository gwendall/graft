import Link from "next/link";
import { DocsSearchTrigger } from "@/components/DocsSearchModal";
import { GraftLogo } from "@/components/GraftLogo";

export function Navbar({ active }: { active?: "home" | "docs" }) {
  return (
    <header className="sticky top-0 z-40 border-b border-[var(--hairline)] bg-[#070b0a]/85 backdrop-blur-xl">
      <div className="mx-auto flex h-15 max-w-6xl items-center justify-between px-5 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center gap-2.5 text-white no-underline">
          <GraftLogo className="h-7 w-7 shadow-md shadow-emerald-500/20" />
          <span className="text-[16px] font-semibold tracking-tight">graft</span>
          <span className="hidden rounded-full border border-emerald-400/25 bg-emerald-400/10 px-2 py-0.5 font-mono text-[10.5px] text-emerald-300 sm:inline">
            v0.4.0
          </span>
        </Link>

        <nav className="flex items-center gap-1 text-[13.5px] sm:gap-2">
          <Link
            href="/#playground"
            className="hidden rounded-full px-3 py-1.5 text-[var(--ink-muted)] no-underline transition hover:bg-white/5 hover:text-white md:inline-flex"
          >
            Forge Generator
          </Link>
          <Link
            href="/docs"
            className={`rounded-full px-3 py-1.5 no-underline transition ${
              active === "docs"
                ? "bg-white/10 font-medium text-white"
                : "text-[var(--ink-muted)] hover:bg-white/5 hover:text-white"
            }`}
          >
            Docs
          </Link>
          <Link
            href="/docs/reference/cli"
            className="hidden rounded-full px-3 py-1.5 text-[var(--ink-muted)] no-underline transition hover:bg-white/5 hover:text-white sm:inline-flex"
          >
            CLI
          </Link>
          <a
            href="https://github.com/gwendall/graft"
            target="_blank"
            rel="noreferrer"
            className="hidden items-center gap-1.5 rounded-full px-3 py-1.5 text-[var(--ink-muted)] no-underline transition hover:bg-white/5 hover:text-white sm:inline-flex"
          >
            <span>GitHub</span>
            <span className="text-[11px] opacity-60">↗</span>
          </a>
          <div className="ml-1">
            <DocsSearchTrigger />
          </div>
        </nav>
      </div>
    </header>
  );
}
