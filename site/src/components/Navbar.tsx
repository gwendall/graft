import Link from "next/link";
import { DocsSearchTrigger } from "@/components/DocsSearchModal";
import { GraftLogo } from "@/components/GraftLogo";
import { ThemeToggle } from "@/components/ThemeToggle";

export function Navbar({ active }: { active?: "home" | "docs" }) {
  return (
    <header className="sticky top-0 z-40 border-b border-[var(--hairline)] bg-[var(--nav-bg)] backdrop-blur-md">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center gap-2.5 text-[var(--ink)] no-underline">
          <GraftLogo className="h-7 w-7" />
          <span className="text-base font-semibold tracking-tight">graft</span>
          <span className="hidden font-mono text-sm text-[var(--ink-dim)] sm:inline">v0.4.0</span>
        </Link>

        <nav aria-label="Primary" className="flex items-center gap-1 text-sm sm:gap-2">
          <Link
            href="/#playground"
            className="hidden rounded-lg px-3 py-1.5 text-[var(--ink-muted)] no-underline transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)] md:inline-flex"
          >
            Forges
          </Link>
          <Link
            href="/docs"
            className={`rounded-lg px-3 py-1.5 no-underline transition-colors ${
              active === "docs"
                ? "bg-[var(--surface-elevated)] font-medium text-[var(--ink)]"
                : "text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)]"
            }`}
          >
            Docs
          </Link>
          <Link
            href="/docs/reference/cli"
            className="hidden rounded-lg px-3 py-1.5 text-[var(--ink-muted)] no-underline transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)] sm:inline-flex"
          >
            CLI
          </Link>
          <a
            href="https://github.com/gwendall/graft"
            target="_blank"
            rel="noreferrer"
            className="hidden items-center gap-1 rounded-lg px-3 py-1.5 text-[var(--ink-muted)] no-underline transition-colors hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)] sm:inline-flex"
          >
            <span>GitHub</span>
            <span className="opacity-60">↗</span>
          </a>
          <div className="ml-1 flex items-center gap-2">
            <DocsSearchTrigger />
            <ThemeToggle />
          </div>
        </nav>
      </div>
    </header>
  );
}
