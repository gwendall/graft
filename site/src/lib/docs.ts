import { existsSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { marked } from "marked";
import { highlightCode, langLabel } from "@/lib/highlight";
import { BASE_PATH } from "@/lib/paths";

export interface DocNavItem {
  slug: string[];
  href: string;
  /** Path relative to repository root (e.g. `docs/getting-started/quickstart.md` or `FAQ.md`). */
  repoFile: string;
  title: string;
  description: string;
}

export interface DocSection {
  title: string;
  items: DocNavItem[];
}

export interface DocHeading {
  id: string;
  text: string;
  level: number;
}

export interface DocPage {
  slug: string[];
  href: string;
  title: string;
  description: string;
  section: string;
  html: string;
  rawMarkdown: string;
  headings: DocHeading[];
  sourcePath: string;
  prev: DocNavItem | null;
  next: DocNavItem | null;
}

export const DOC_SECTIONS: DocSection[] = [
  {
    title: "Getting Started",
    items: [
      {
        slug: ["getting-started", "quickstart"],
        href: "/docs/getting-started/quickstart",
        repoFile: "docs/getting-started/quickstart.md",
        title: "Quickstart (2 Min)",
        description: "Install graft-sync, mount a remote folder, run 3-way merge pull, and push an isolated PR branch.",
      },
      {
        slug: ["guides", "how-it-works"],
        href: "/docs/guides/how-it-works",
        repoFile: "docs/guides/how-it-works.md",
        title: "How It Works",
        description: "Zero-worktree Git reads, bare blobless cache, canonical hashing, 3-way merge, and syntax-aware headers.",
      },
    ],
  },
  {
    title: "Guides",
    items: [
      {
        slug: ["guides", "multi-forge"],
        href: "/docs/guides/multi-forge",
        repoFile: "docs/guides/multi-forge.md",
        title: "Multi-Forge & Proxies",
        description: "GitHub, GHE, GitLab subgroups, Bitbucket, Codeberg, Gitea/Forgejo, Azure DevOps, CodeCommit, SourceHut & HTTP_PROXY.",
      },
      {
        slug: ["guides", "workflows-and-agents"],
        href: "/docs/guides/workflows-and-agents",
        repoFile: "docs/guides/workflows-and-agents.md",
        title: "Teams, Forks & AI Agents",
        description: "Multi-machine links, intentional --fork files, autonomous graft reconcile CI, and AI coding agent workflows.",
      },
      {
        slug: ["guides", "security"],
        href: "/docs/guides/security",
        repoFile: "docs/guides/security.md",
        title: "Security & Threat Model",
        description: "Untrusted manifest guards, symlink/NTFS junction blocking, .git RCE prevention, and credential stripping.",
      },
      {
        slug: ["faq"],
        href: "/docs/faq",
        repoFile: "FAQ.md",
        title: "FAQ & Comparisons",
        description: "Why not DIY rsync, git subtree, vendir, Copybara, or private npm? Deep engineering Q&A.",
      },
    ],
  },
  {
    title: "Reference",
    items: [
      {
        slug: ["reference", "cli"],
        href: "/docs/reference/cli",
        repoFile: "docs/reference/cli.md",
        title: "CLI Reference",
        description: "Every command, flag, --json contract, and deterministic exit codes (0, 1, 2, 3).",
      },
      {
        slug: ["reference", "api"],
        href: "/docs/reference/api",
        repoFile: "docs/reference/api.md",
        title: "JS / TypeScript API",
        description: "Zero-dependency ESM library and strict TypeScript declarations for programmatic sync.",
      },
      {
        slug: ["reference", "manifest"],
        href: "/docs/reference/manifest",
        repoFile: "docs/reference/manifest.md",
        title: "Manifest & Config",
        description: "graft.json schema, ~/.config/graft/links.json, .graft.local.json, and environment variables.",
      },
      {
        slug: ["skill"],
        href: "/docs/skill",
        repoFile: "SKILL.md",
        title: "Agent Skill (SKILL.md)",
        description: "Drop-in instructions for Claude Code, Codex, Cursor, Windsurf, and Antigravity.",
      },
    ],
  },
];

const REPO_ROOT = resolve(process.cwd(), "..");
const ALL_ITEMS = DOC_SECTIONS.flatMap((s) => s.items);
const FILE_TO_HREF = new Map(ALL_ITEMS.map((i) => [i.repoFile.toLowerCase(), i.href]));

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function slugifyHeading(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/`/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function rewriteLink(currentRepoFile: string, href: string): string {
  if (!href || href.startsWith("#") || href.startsWith("http://") || href.startsWith("https://") || href.startsWith("mailto:")) {
    return href;
  }
  if (href.startsWith("/")) {
    return `${BASE_PATH}${href}`;
  }
  const [rawPath, hash] = href.split("#");
  if (!rawPath) return href;
  if (rawPath.endsWith("llms.txt")) return `${BASE_PATH}/llms.txt`;
  if (rawPath.toLowerCase().endsWith("skill.md")) return `${BASE_PATH}/skill.md`;
  if (rawPath.toLowerCase().endsWith("agents.md")) return `${BASE_PATH}/agents.md`;

  const baseDir = dirname(currentRepoFile);
  const joined = posix.normalize(baseDir === "." ? rawPath : posix.join(baseDir, rawPath));
  const mapped = FILE_TO_HREF.get(joined.toLowerCase());
  if (mapped) {
    return `${BASE_PATH}${mapped}${hash ? `#${hash}` : ""}`;
  }
  return `https://github.com/gwendall/graft/blob/main/${joined.replace(/^\.\//, "")}`;
}

export function getAllDocSlugs(): string[][] {
  return ALL_ITEMS.map((i) => i.slug);
}

export async function getDocPage(slug: string[]): Promise<DocPage | null> {
  const key = slug.join("/");
  const idx = ALL_ITEMS.findIndex((i) => i.slug.join("/") === key);
  if (idx === -1) return null;
  const item = ALL_ITEMS[idx];
  const section = DOC_SECTIONS.find((s) => s.items.some((x) => x.href === item.href))?.title ?? "Docs";

  const fullPath = resolve(REPO_ROOT, item.repoFile);
  if (!existsSync(fullPath)) return null;
  let raw = readFileSync(fullPath, "utf8");

  // Strip YAML frontmatter if present (e.g. SKILL.md)
  raw = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, "");

  const rewritten = raw.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const nextUrl = rewriteLink(item.repoFile, url.trim());
    return `[${label}](${nextUrl})`;
  });

  const codeBlocks: { placeholder: string; code: string; lang?: string }[] = [];
  const headings: DocHeading[] = [];
  const renderer = new marked.Renderer();

  renderer.heading = ({ tokens, depth }) => {
    const htmlText = marked.Parser.parseInline(tokens);
    const plain = decodeHtmlEntities(htmlText.replace(/<[^>]+>/g, ""));
    const id = slugifyHeading(plain);
    if (depth === 2 || depth === 3) {
      headings.push({ id, text: plain, level: depth });
    }
    return `<h${depth} id="${id}">${htmlText}</h${depth}>\n`;
  };

  renderer.codespan = ({ text }) => {
    const cls = text.length > 26 ? ' class="code-wrap"' : "";
    return `<code${cls}>${escapeHtml(text)}</code>`;
  };

  renderer.code = ({ text, lang }) => {
    const placeholder = `<!--SHIKI_BLOCK_${codeBlocks.length}-->`;
    codeBlocks.push({ placeholder, code: text, lang });
    return `${placeholder}\n`;
  };

  let html = marked.parse(rewritten, { renderer, gfm: true }) as string;

  // Wrap every Markdown table in a horizontally scrollable container so wide tables
  // never overflow the middle reading column or collide with the right TOC rail.
  html = html.replace(/<table(\b[^>]*)>([\s\S]*?)<\/table>/g, '<div class="doc-table-wrap"><table$1>$2</table></div>');

  for (const block of codeBlocks) {
    const highlighted = await highlightCode(block.code, block.lang);
    const label = langLabel(block.lang);
    const wrapped = `<div class="doc-code-frame">
  <div class="doc-code-header">
    <span class="doc-code-lang">${label}</span>
    <button type="button" class="doc-copy-btn" data-label="Copy">Copy</button>
  </div>
  ${highlighted}
</div>`;
    html = html.replace(block.placeholder, wrapped);
  }

  return {
    slug: item.slug,
    href: item.href,
    title: item.title,
    description: item.description,
    section,
    html,
    rawMarkdown: raw,
    headings,
    sourcePath: item.repoFile,
    prev: idx > 0 ? ALL_ITEMS[idx - 1] : null,
    next: idx < ALL_ITEMS.length - 1 ? ALL_ITEMS[idx + 1] : null,
  };
}
