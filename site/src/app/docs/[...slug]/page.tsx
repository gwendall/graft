import Link from "next/link";
import { notFound } from "next/navigation";
import { Navbar } from "@/components/Navbar";
import { DocCodeCopy } from "@/components/DocCodeCopy";
import { DocRightRailActions } from "@/components/DocRightRailActions";
import { MobileDocsNav } from "@/components/MobileDocsNav";
import { DOC_SECTIONS, getAllDocSlugs, getDocPage } from "@/lib/docs";
import { assetPath } from "@/lib/paths";

export function generateStaticParams() {
  return getAllDocSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const doc = await getDocPage(slug);
  if (!doc) return { title: "Not Found | Graft Docs" };
  return {
    title: `${doc.title} | Graft Docs`,
    description: doc.description,
  };
}

export default async function DocDetailPage({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const doc = await getDocPage(slug);
  if (!doc) notFound();

  return (
    <div className="min-h-screen overflow-x-clip bg-[var(--bg)] text-[var(--ink)]">
      <Navbar active="docs" />
      <DocCodeCopy />

      <div className="mx-auto grid max-w-7xl grid-cols-1 gap-10 px-5 py-12 sm:px-6 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[220px_minmax(0,1fr)_230px]">
        {/* Left Sidebar */}
        <aside aria-label="Documentation navigation" className="hidden lg:block">
          <nav className="sticky top-24 max-h-[calc(100vh-7rem)] space-y-6 overflow-y-auto pr-3">
            {DOC_SECTIONS.map((section) => (
              <div key={section.title}>
                <div className="mb-2 text-sm font-semibold text-[var(--ink-dim)]">
                  {section.title}
                </div>
                <ul className="space-y-1">
                  {section.items.map((item) => {
                    const active = item.href === doc.href;
                    return (
                      <li key={item.href}>
                        <Link
                          href={item.href}
                          aria-current={active ? "page" : undefined}
                          className={`block rounded-lg px-3 py-1.5 text-sm no-underline transition-colors ${
                            active
                              ? "bg-[var(--accent-soft)] font-semibold text-[var(--accent-ink)]"
                              : "text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink)]"
                          }`}
                        >
                          {item.title}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
        </aside>

        {/* Main Content */}
        <main id="main-content" tabIndex={-1} className="min-w-0 outline-none">
        <article className="min-w-0">
          <MobileDocsNav
            sections={DOC_SECTIONS}
            currentHref={doc.href}
            currentTitle={doc.title}
          />
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 text-sm text-[var(--ink-dim)]">
            <div className="flex items-center gap-2">
              <Link href="/docs" className="hover:text-[var(--ink)]">
                Docs
              </Link>
              <span>/</span>
              <span className="text-[var(--ink-muted)]">{doc.section}</span>
            </div>
            <div className="flex items-center gap-4">
              <a href={assetPath("/llms.txt")} className="font-mono hover:text-[var(--ink)]">
                llms.txt
              </a>
              <a
                href={`https://github.com/gwendall/graft/blob/main/${doc.sourcePath}`}
                target="_blank"
                rel="noreferrer"
                className="hover:text-[var(--ink)]"
              >
                Edit on GitHub
              </a>
            </div>
          </div>

          <div
            className="doc-prose"
            dangerouslySetInnerHTML={{ __html: doc.html }}
          />

          {/* Prev / Next */}
          <div className="mt-16 grid gap-4 border-t border-[var(--hairline)] pt-8 sm:grid-cols-2">
            {doc.prev ? (
              <Link
                href={doc.prev.href}
                className="surface-panel rounded-xl p-4 no-underline transition-colors hover:border-[var(--hairline-strong)]"
              >
                <div className="text-sm text-[var(--ink-dim)]">Previous</div>
                <div className="mt-1 text-base font-semibold text-[var(--ink)]">
                  ← {doc.prev.title}
                </div>
              </Link>
            ) : (
              <div />
            )}
            {doc.next && (
              <Link
                href={doc.next.href}
                className="surface-panel rounded-xl p-4 text-right no-underline transition-colors hover:border-[var(--hairline-strong)]"
              >
                <div className="text-sm text-[var(--ink-dim)]">Next</div>
                <div className="mt-1 text-base font-semibold text-[var(--ink)]">
                  {doc.next.title} →
                </div>
              </Link>
            )}
          </div>
        </article>
        </main>

        {/* Right On-Page TOC */}
        <aside aria-label="On this page" className="hidden xl:block">
          <div className="sticky top-24 max-h-[calc(100vh-7rem)] space-y-2.5 overflow-y-auto border-l border-[var(--hairline)] pr-2 pl-4">
            <div className="text-sm font-semibold text-[var(--ink-dim)]">On This Page</div>
            <ul className="space-y-2 text-sm">
              {doc.headings.map((h) => (
                <li key={h.id} className={h.level === 3 ? "pl-3" : ""}>
                  <a
                    href={`#${h.id}`}
                    className="block leading-snug text-[var(--ink-muted)] no-underline transition-colors hover:text-[var(--ink)]"
                  >
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
            <DocRightRailActions sourcePath={doc.sourcePath} rawMarkdown={doc.rawMarkdown} />
          </div>
        </aside>
      </div>

      <footer className="border-t border-[var(--hairline)] py-8">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-4 px-5 text-sm text-[var(--ink-dim)] sm:flex-row sm:px-6">
          <span>Graft · MIT License · Network-first source-synced vendoring across Git repos.</span>
          <a
            href="https://github.com/gwendall/graft"
            target="_blank"
            rel="noreferrer"
            className="no-underline hover:text-[var(--ink)]"
          >
            GitHub ↗
          </a>
        </div>
      </footer>
    </div>
  );
}
