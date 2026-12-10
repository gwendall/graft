import { createHash } from "node:crypto";
import path from "node:path";
import type { CommentStyle } from "./types.js";

const MARKER_PREFIX = "@graft-source ";
const HINT_PREFIX = "Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const LINE_COMMENT_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts",
  ".js", ".jsx", ".mjs", ".cjs",
  ".scss", ".less", ".jsonc", ".prisma",
  ".swift", ".rs", ".go", ".java", ".kt", ".kts",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".dart", ".zig",
]);

const DASH_COMMENT_EXTS = new Set([
  ".sql", ".lua",
]);

const BLOCK_COMMENT_EXTS = new Set([
  ".css",
]);

const HASH_COMMENT_EXTS = new Set([
  ".py", ".sh", ".bash", ".zsh", ".rb", ".yml", ".yaml", ".toml", ".env", ".graphql", ".gql",
]);

const HTML_COMMENT_EXTS = new Set([
  ".md", ".html", ".htm", ".xml", ".svg", ".vue", ".svelte",
]);

const JSX_COMMENT_EXTS = new Set([
  ".mdx",
]);

export function commentStyleForFile(relPath: string): CommentStyle | null {
  const ext = path.extname(relPath).toLowerCase();
  if (LINE_COMMENT_EXTS.has(ext)) return "line";
  if (DASH_COMMENT_EXTS.has(ext)) return "dash";
  if (BLOCK_COMMENT_EXTS.has(ext)) return "block";
  if (HASH_COMMENT_EXTS.has(ext)) return "hash";
  if (HTML_COMMENT_EXTS.has(ext)) return "html";
  if (JSX_COMMENT_EXTS.has(ext)) return "jsx";
  return null;
}

/**
 * Returns true for binary files OR non-UTF-8 text encodings (e.g. Latin-1 / Shift-JIS)
 * so graft never silently corrupts non-UTF-8 bytes into U+FFFD replacement characters.
 */
export function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  try {
    UTF8_DECODER.decode(buf);
    return false;
  } catch {
    return true;
  }
}

/**
 * Splits off leading lines that MUST remain above any provenance comment to avoid breaking
 * parsers/runtimes:
 * - Shebangs (`#!`)
 * - Python PEP 263 encoding cookies (`# -*- coding: ... -*-`) in lines 1-2
 * - Markdown/MDX YAML frontmatter (`--- ... ---`)
 * - XML/HTML declarations (`<?xml ...?>`, `<!DOCTYPE ...>`)
 * - CSS `@charset`
 * - JS/TS directive prologues (`'use client'`, `'use server'`, `'use strict'`),
 *   triple-slash references (`/// <reference ... />`), `@ts-nocheck`/`@ts-check`,
 *   leading `/* eslint-disable * /`, and leading pragma docblocks (`/** @jest-environment / @jsx... * /`)
 */
function splitProtectedPrologue(
  lines: string[],
  style: CommentStyle,
  relPath: string,
): { prologue: string[]; restIndex: number; skipStamp?: boolean } {
  const ext = path.extname(relPath || "").toLowerCase();
  let i = 0;

  // 1. Markdown / MDX YAML frontmatter at top of file (column-0 delimiters, not horizontal rules)
  if ((ext === ".md" || ext === ".mdx") && /^---[ \t]*$/.test(lines[0] ?? "")) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j])) {
        const inner = lines.slice(1, j);
        const nonEmpty = inner.filter((l) => l.trim().length > 0);
        const isValidFrontmatter =
          nonEmpty.length === 0 ||
          (nonEmpty.some((l) => /^[A-Za-z0-9_.-]+\s*:/.test(l)) && !/^#{1,6}\s/.test(nonEmpty[0].trimStart()));
        if (isValidFrontmatter) {
          return { prologue: lines.slice(0, j + 1), restIndex: j + 1 };
        }
        break;
      }
    }
  }

  // 2. Shebang on line 1 (all languages)
  if (lines[i]?.trimStart().startsWith("#!")) {
    i += 1;
  }

  // 3. Python PEP 263 coding declaration (must stay within lines 1-2)
  if (ext === ".py" && i <= 1 && lines[i] && /^#.*coding[:=]\s*[-\w.]+/.test(lines[i].trimStart())) {
    i += 1;
  }

  // 4. XML / HTML / CSS / JS-TS prologues
  while (i < lines.length) {
    const trimmed = lines[i].trimStart();
    if (style === "html" && /^<\?xml\b/i.test(trimmed)) {
      let end = i;
      while (end < lines.length && !lines[end].includes("?>")) {
        end += 1;
      }
      if (end < lines.length) {
        const closeIdx = lines[end].indexOf("?>");
        const trailing = lines[end].slice(closeIdx + 2).trim();
        if (trailing.length > 0) {
          return { prologue: lines.slice(0, i), restIndex: i, skipStamp: true };
        }
        i = end + 1;
      } else {
        i = lines.length;
      }
      continue;
    }
    if (style === "html" && /^<!doctype\b/i.test(trimmed)) {
      let end = i;
      let bracketDepth = 0;
      let quote: string | null = null;
      let closed = false;
      let closeCol = -1;
      while (end < lines.length && !closed) {
        const line = lines[end];
        for (let k = 0; k < line.length; k++) {
          const ch = line[k];
          if (quote) {
            if (ch === quote) quote = null;
            continue;
          }
          if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
          }
          if (ch === "[") bracketDepth += 1;
          else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
          else if (ch === ">" && bracketDepth === 0) {
            closed = true;
            closeCol = k;
            break;
          }
        }
        if (closed) {
          const trailing = line.slice(closeCol + 1).trim();
          if (trailing.length > 0) {
            return { prologue: lines.slice(0, i), restIndex: i, skipStamp: true };
          }
        }
        end += 1;
      }
      i = end;
      continue;
    }
    if (style === "block" && /^@charset\b/i.test(trimmed)) {
      i += 1;
      continue;
    }
    if (style === "line") {
      // Never swallow an existing graft marker as prologue!
      if (trimmed.startsWith(`// ${MARKER_PREFIX}`)) break;
      if (
        /^['"]use (?:client|server|strict)['"]\s*;?$/.test(trimmed) ||
        /^\/\/\/\s*<reference\b/.test(trimmed) ||
        /^\/\/\s*@ts-(?:nocheck|check)\b/.test(trimmed) ||
        /^\/\*\s*eslint-disable\b.*\*\/$/.test(trimmed) ||
        (ext === ".go" && /^\/\/(?:go:build\b|\s*\+build\b)/.test(trimmed))
      ) {
        i += 1;
        continue;
      }
      // Multi-line leading docblock pragma (e.g. /** @jest-environment jsdom */ or /** @jsxImportSource ... */)
      if (/^\/\*\*/.test(trimmed)) {
        let end = i;
        let hasPragma = false;
        while (end < lines.length) {
          if (/@(?:jest-environment|jsxImportSource|jsx|jsxFrag|jsxRuntime|flow)\b/.test(lines[end])) {
            hasPragma = true;
          }
          if (lines[end].includes("*/")) break;
          end += 1;
        }
        if (hasPragma && end < lines.length) {
          i = end + 1;
          continue;
        }
      }
    }
    break;
  }

  return { prologue: lines.slice(0, i), restIndex: i };
}

function isMarkerLine(line: string, style: CommentStyle): boolean {
  if (style === "line") return line.startsWith(`// ${MARKER_PREFIX}`);
  if (style === "dash") return line.startsWith(`-- ${MARKER_PREFIX}`);
  if (style === "hash") return line.startsWith(`# ${MARKER_PREFIX}`);
  if (style === "block") {
    return line.startsWith(`/* ${MARKER_PREFIX}`) && line.endsWith(" */") && line.indexOf("*/") === line.length - 2;
  }
  if (style === "html") {
    return line.startsWith(`<!-- ${MARKER_PREFIX}`) && line.endsWith(" -->") && line.indexOf("-->") === line.length - 3;
  }
  if (style === "jsx") {
    return line.startsWith(`{/* ${MARKER_PREFIX}`) && line.endsWith(" */}") && line.indexOf("*/}") === line.length - 3;
  }
  return false;
}

function detectEol(text: string): "\r\n" | "\n" {
  const crlf = text.indexOf("\r\n");
  if (crlf === -1) return "\n";
  const lf = text.indexOf("\n");
  return crlf < lf ? "\r\n" : "\n";
}

/**
 * Strips any leading graft provenance header from a text file so hashes,
 * 3-way merges, and upstream pushes always operate on canonical source text.
 */
export function stripProvenanceHeader(text: string, relPath: string): string {
  const style = commentStyleForFile(relPath);
  if (!style || text.length === 0) return text;

  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);

  const { prologue, restIndex } = splitProtectedPrologue(lines, style, relPath);
  const first = lines[restIndex] ?? "";
  if (!isMarkerLine(first, style)) return text;

  let next = restIndex + 1;
  const second = lines[next] ?? "";
  if (second.includes("Synced by graft.")) {
    next += 1;
  }

  const rebuilt = [...prologue, ...lines.slice(next)].join(eol);
  return hasBom ? `\uFEFF${rebuilt}` : rebuilt;
}

/**
 * Prepends a 2-line AI-agent and human readable provenance header after any protected prologue.
 * Never touches empty files, binary/non-UTF-8 files, or JSON files.
 */
export function stampProvenanceHeader(
  text: string,
  relPath: string,
  meta: { repo: string; sourceRelPath: string; commit: string },
): string {
  const style = commentStyleForFile(relPath);
  if (!style || text.length === 0) return text;

  const clean = stripProvenanceHeader(text, relPath);
  if (clean.length === 0) return clean;

  const hasBom = clean.startsWith("\uFEFF");
  const body = hasBom ? clean.slice(1) : clean;
  if (body.length === 0) return clean;

  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);
  const { prologue, restIndex, skipStamp } = splitProtectedPrologue(lines, style, relPath);
  if (skipStamp) return clean;

  const ext = path.extname(relPath).toLowerCase();
  const shortSha = (meta.commit || "local").slice(0, 10);
  const sourceRef = `${meta.repo}:${meta.sourceRelPath}@${shortSha}`;

  // Skip stamping if sourceRef would break comment syntax (e.g. XML 1.0 §2.5 forbids `--` inside `<!-- -->`, `*/` in block/JSX comments)
  if (/[\r\n]/.test(sourceRef)) return clean;
  if (style === "html" && (sourceRef.includes("-->") || ((ext === ".xml" || ext === ".svg") && sourceRef.includes("--")))) {
    return clean;
  }
  if ((style === "block" || style === "jsx") && sourceRef.includes("*/")) {
    return clean;
  }

  let headerLines: string[];
  if (style === "line") {
    headerLines = [`// ${MARKER_PREFIX}${sourceRef}`, `// ${HINT_PREFIX}`];
  } else if (style === "dash") {
    headerLines = [`-- ${MARKER_PREFIX}${sourceRef}`, `-- ${HINT_PREFIX}`];
  } else if (style === "block") {
    headerLines = [`/* ${MARKER_PREFIX}${sourceRef} */`, `/* ${HINT_PREFIX} */`];
  } else if (style === "hash") {
    headerLines = [`# ${MARKER_PREFIX}${sourceRef}`, `# ${HINT_PREFIX}`];
  } else if (style === "jsx") {
    headerLines = [`{/* ${MARKER_PREFIX}${sourceRef} */}`, `{/* ${HINT_PREFIX} */}`];
  } else {
    headerLines = [`<!-- ${MARKER_PREFIX}${sourceRef} -->`, `<!-- ${HINT_PREFIX} -->`];
  }

  const rebuilt = [...prologue, ...headerLines, ...lines.slice(restIndex)].join(eol);
  return hasBom ? `\uFEFF${rebuilt}` : rebuilt;
}

/**
 * Returns true if `text` already carries a valid `@graft-source <repo>:<sourceRelPath>@<commit>`
 * header at its expected position (or if stamping is a no-op for this file type/prologue).
 * Used by `graft pull` to avoid rewriting headers on untouched files when only unrelated
 * upstream files changed (zero diff noise & clean `git blame`).
 */
export function hasExpectedProvenanceHeader(
  text: string,
  relPath: string,
  { repo, sourceRelPath }: { repo: string; sourceRelPath: string },
): boolean {
  const style = commentStyleForFile(relPath);
  if (!style || text.length === 0) return true;

  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  if (body.length === 0) return true;

  const lines = body.split(/\r?\n/);
  const { restIndex, skipStamp } = splitProtectedPrologue(lines, style, relPath);
  if (skipStamp) return true;

  const ext = path.extname(relPath).toLowerCase();
  const prefix = `${repo}:${sourceRelPath}@`;
  if (/[\r\n]/.test(prefix)) return true;
  if (style === "html" && (prefix.includes("-->") || ((ext === ".xml" || ext === ".svg") && prefix.includes("--")))) {
    return true;
  }
  if ((style === "block" || style === "jsx") && prefix.includes("*/")) {
    return true;
  }

  const first = lines[restIndex] ?? "";
  let open = "";
  let close = "";
  let expectedHint = "";
  if (style === "line") {
    open = `// ${MARKER_PREFIX}${prefix}`;
    expectedHint = `// ${HINT_PREFIX}`;
  } else if (style === "dash") {
    open = `-- ${MARKER_PREFIX}${prefix}`;
    expectedHint = `-- ${HINT_PREFIX}`;
  } else if (style === "block") {
    open = `/* ${MARKER_PREFIX}${prefix}`;
    close = " */";
    expectedHint = `/* ${HINT_PREFIX} */`;
  } else if (style === "hash") {
    open = `# ${MARKER_PREFIX}${prefix}`;
    expectedHint = `# ${HINT_PREFIX}`;
  } else if (style === "jsx") {
    open = `{/* ${MARKER_PREFIX}${prefix}`;
    close = " */}";
    expectedHint = `{/* ${HINT_PREFIX} */}`;
  } else {
    open = `<!-- ${MARKER_PREFIX}${prefix}`;
    close = " -->";
    expectedHint = `<!-- ${HINT_PREFIX} -->`;
  }

  if (!first.startsWith(open)) return false;
  if (close && !first.endsWith(close)) return false;
  const shaPart = first.slice(open.length, close ? first.length - close.length : first.length);
  if (!/^(?:[0-9a-f]{7,40}|local)$/i.test(shaPart)) return false;

  const second = lines[restIndex + 1] ?? "";
  if (second !== expectedHint) return false;

  // Reject mispositioned headers sitting ABOVE a protected prologue (e.g. `'use client'` or `//go:build`)
  const afterHeader = lines.slice(restIndex + 2);
  if (afterHeader.length > 0 && splitProtectedPrologue(afterHeader, style, relPath).restIndex > 0) {
    return false;
  }

  return true;
}

/**
 * Computes a deterministic cross-platform SHA-256 hash of a file's canonical content.
 * For valid UTF-8 text files: strips provenance header (unless `stripHeader: false`) AND normalizes CRLF -> LF.
 * For binary or non-UTF-8 files: hashes raw bytes untouched.
 */
export function hashCanonicalBuffer(
  buf: Buffer,
  relPath: string,
  { stripHeader = true }: { stripHeader?: boolean } = {},
): string {
  const hash = createHash("sha256");
  if (isBinaryBuffer(buf)) {
    hash.update(buf);
  } else {
    const raw = buf.toString("utf8");
    const clean = (stripHeader ? stripProvenanceHeader(raw, relPath) : raw).replace(/\r\n/g, "\n");
    hash.update(clean, "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Returns true if a non-binary buffer contains unresolved Git 3-way conflict markers
 * in valid `<<<<<<<` -> `=======` -> `>>>>>>>` order (supporting both labeled and bare markers).
 * For Markdown/MDX files, ignores generic conflict examples inside properly closed fenced code
 * blocks (``` / ~~~) per CommonMark §4.5, while STILL detecting real graft merge conflicts
 * (`<<<<<<< local:...` / `>>>>>>> upstream@...`) inside code blocks and never letting unclosed
 * or inline backtick spans blind the rest of the document.
 */
export function hasConflictMarkers(buf: Buffer | null | undefined, relPath = ""): boolean {
  if (!buf || isBinaryBuffer(buf)) return false;
  const text = buf.toString("utf8");
  const ext = relPath ? path.extname(relPath).toLowerCase() : "";
  const isMarkdown = ext === ".md" || ext === ".mdx";
  const lines = text.split(/\r?\n/);

  let fenceChar: string | null = null;
  let fenceLen = 0;
  let fenceStartIdx = -1;
  let stage = 0; // 0 = waiting for <<<<<<<, 1 = waiting for =======, 2 = waiting for >>>>>>>
  let graftFenceStage = 0; // detects real graft-emitted conflict markers even inside closed Markdown fences

  const scanPlain = (startIdx: number): boolean => {
    let s = 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (s === 0 && /^<{7}(?:\s|$)/.test(line)) {
        s = 1;
      } else if (s === 1 && /^={7}$/.test(line)) {
        s = 2;
      } else if (s === 2 && /^>{7}(?:\s|$)/.test(line)) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isMarkdown) {
      const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        const len = fenceMatch[1].length;
        const rest = line.slice(fenceMatch[0].length);
        if (!fenceChar) {
          // CommonMark §4.5: backtick fence info strings cannot contain backticks (prevents ```inline``` spans opening a fence),
          // and never open a fence mid-conflict so conflicts spanning fence openers cannot be hidden.
          if (stage === 0 && (ch !== "`" || !rest.includes("`"))) {
            fenceChar = ch;
            fenceLen = len;
            fenceStartIdx = i;
            graftFenceStage = 0;
            continue;
          }
        } else if (ch === fenceChar && len >= fenceLen && rest.trim() === "") {
          fenceChar = null;
          fenceLen = 0;
          fenceStartIdx = -1;
          graftFenceStage = 0;
          continue;
        }
      }
      if (fenceChar) {
        if (graftFenceStage === 0 && /^<{7}\s+local:/.test(line)) {
          graftFenceStage = 1;
        } else if (graftFenceStage === 1 && /^={7}$/.test(line)) {
          graftFenceStage = 2;
        } else if (graftFenceStage === 2 && /^>{7}\s+upstream@/.test(line)) {
          return true;
        }
        continue;
      }
    }

    if (stage === 0 && /^<{7}(?:\s|$)/.test(line)) {
      stage = 1;
    } else if (stage === 1 && /^={7}$/.test(line)) {
      stage = 2;
    } else if (stage === 2 && /^>{7}(?:\s|$)/.test(line)) {
      return true;
    }
  }

  // If a Markdown fence was never closed, re-scan from the opener without fence-skipping
  if (isMarkdown && fenceChar && fenceStartIdx >= 0) {
    return scanPlain(fenceStartIdx + 1);
  }
  return false;
}
