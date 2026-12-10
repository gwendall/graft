/**
 * Lightweight zero-dependency client-side syntax tokenizers matching Shiki's
 * `github-dark-default` palette exactly so interactive playground outputs
 * (dynamic JSON & Shell commands) stay visually identical to server-rendered
 * Shiki code blocks with zero latency and zero WASM bundle overhead.
 */

export interface HighlightToken {
  text: string;
  color: string;
}

const GITHUB_DARK = {
  plain: "#E6EDF3",
  jsonKey: "#7EE787",
  string: "#A5D6FF",
  literal: "#79C0FF",
  command: "#FFA657",
  flag: "#79C0FF",
  operator: "#FF7B72",
  comment: "#8B949E",
} as const;

const JSON_TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?/g;

export function tokenizeJson(source: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let lastIndex = 0;

  for (const match of source.matchAll(JSON_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ text: source.slice(lastIndex, idx), color: GITHUB_DARK.plain });
    }

    const [full, quoted, colonSuffix, keyword] = match;
    if (quoted !== undefined) {
      if (colonSuffix !== undefined) {
        tokens.push({ text: quoted, color: GITHUB_DARK.jsonKey });
        tokens.push({ text: colonSuffix, color: GITHUB_DARK.plain });
      } else {
        tokens.push({ text: quoted, color: GITHUB_DARK.string });
      }
    } else if (keyword !== undefined) {
      tokens.push({ text: full, color: GITHUB_DARK.literal });
    } else {
      tokens.push({ text: full, color: GITHUB_DARK.literal });
    }

    lastIndex = idx + full.length;
  }

  if (lastIndex < source.length) {
    tokens.push({ text: source.slice(lastIndex), color: GITHUB_DARK.plain });
  }

  return tokens;
}

const SHELL_LINE_TOKEN_RE = /(\s+|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\$|[^\s\\]+)/g;

export function tokenizeShell(source: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const lines = source.split("\n");
  let expectCommand = true;

  lines.forEach((line, lineIdx) => {
    let lineContinued = false;

    for (const match of line.matchAll(SHELL_LINE_TOKEN_RE)) {
      const part = match[0];
      if (!part) continue;

      if (/^\s+$/.test(part)) {
        tokens.push({ text: part, color: GITHUB_DARK.plain });
      } else if (part.startsWith("#")) {
        tokens.push({ text: part, color: GITHUB_DARK.comment });
      } else if (part === "\\") {
        lineContinued = true;
        tokens.push({ text: part, color: GITHUB_DARK.operator });
      } else if (expectCommand) {
        expectCommand = false;
        tokens.push({ text: part, color: GITHUB_DARK.command });
      } else if (part.startsWith("-")) {
        tokens.push({ text: part, color: GITHUB_DARK.flag });
      } else {
        tokens.push({ text: part, color: GITHUB_DARK.string });
      }
    }

    if (lineIdx < lines.length - 1) {
      tokens.push({ text: "\n", color: GITHUB_DARK.plain });
    }
    if (!lineContinued) {
      expectCommand = true;
    }
  });

  return tokens;
}
