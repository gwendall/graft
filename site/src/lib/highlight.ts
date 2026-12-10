import { createHighlighter, type Highlighter } from "shiki";

const LOADED_LANGS = [
  "typescript",
  "tsx",
  "javascript",
  "bash",
  "yaml",
  "json",
  "markdown",
  "diff",
  "text",
] as const;

type SupportedLang = (typeof LOADED_LANGS)[number];

const LANG_ALIASES: Record<string, SupportedLang> = {
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  bash: "bash",
  console: "bash",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  text: "text",
  txt: "text",
  plaintext: "text",
};

const DISPLAY_LABELS: Record<string, string> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  bash: "Shell",
  yaml: "YAML",
  json: "JSON",
  markdown: "Markdown",
  diff: "Diff",
  text: "Plain Text",
};

let highlighterPromise: Promise<Highlighter> | null = null;

function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: ["github-dark-default"],
      langs: [...LOADED_LANGS],
    });
  }
  return highlighterPromise;
}

export function normalizeLang(raw?: string): SupportedLang {
  if (!raw) return "text";
  const key = raw.trim().toLowerCase().split(/\s+/)[0];
  return LANG_ALIASES[key] ?? "text";
}

export function langLabel(raw?: string): string {
  const norm = normalizeLang(raw);
  return DISPLAY_LABELS[norm] ?? norm.toUpperCase();
}

export async function highlightCode(code: string, rawLang?: string): Promise<string> {
  const highlighter = await getHighlighter();
  const lang = normalizeLang(rawLang);
  const trimmed = code.replace(/\n$/, "");
  return highlighter.codeToHtml(trimmed, {
    lang,
    theme: "github-dark-default",
    transformers: [
      {
        pre(node) {
          if (node.properties.style && typeof node.properties.style === "string") {
            node.properties.style = node.properties.style.replace(/background-color:[^;]+;?/g, "");
          }
          const existing = String(node.properties.class ?? "");
          node.properties.class = `${existing} shiki-pre`.trim();
        },
      },
    ],
  });
}
