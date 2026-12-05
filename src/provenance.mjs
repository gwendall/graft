import { createHash } from "node:crypto";
import path from "node:path";

const MARKER_PREFIX = "@graft-source ";
const HINT_PREFIX = "Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.";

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
  ".md", ".mdx", ".html", ".htm", ".xml", ".svg", ".vue", ".svelte",
]);

export function commentStyleForFile(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (LINE_COMMENT_EXTS.has(ext)) return "line";
  if (DASH_COMMENT_EXTS.has(ext)) return "dash";
  if (BLOCK_COMMENT_EXTS.has(ext)) return "block";
  if (HASH_COMMENT_EXTS.has(ext)) return "hash";
  if (HTML_COMMENT_EXTS.has(ext)) return "html";
  return null;
}

export function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isProtectedPrologueLine(line, style) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#!")) return true;
  if (style === "html" && (/^<\?xml\b/i.test(trimmed) || /^<!doctype\b/i.test(trimmed))) {
    return true;
  }
  if (style === "block" && /^@charset\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function isMarkerLine(line, style) {
  if (style === "line") return line.startsWith(`// ${MARKER_PREFIX}`);
  if (style === "dash") return line.startsWith(`-- ${MARKER_PREFIX}`);
  if (style === "block") return line.startsWith(`/* ${MARKER_PREFIX}`);
  if (style === "hash") return line.startsWith(`# ${MARKER_PREFIX}`);
  if (style === "html") return line.startsWith(`<!-- ${MARKER_PREFIX}`);
  return false;
}

function detectEol(text) {
  const crlf = text.indexOf("\r\n");
  if (crlf === -1) return "\n";
  const lf = text.indexOf("\n");
  return crlf < lf ? "\r\n" : "\n";
}

/**
 * Strips any leading graft provenance header from a text file so hashes,
 * 3-way merges, and upstream pushes always operate on canonical source text.
 * Preserves BOM, shebangs, <?xml ...?>, <!DOCTYPE ...>, @charset, and original EOL.
 */
export function stripProvenanceHeader(text, relPath) {
  const style = commentStyleForFile(relPath);
  if (!style || text.length === 0) return text;

  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);

  let start = 0;
  const prologue = [];
  while (start < lines.length && isProtectedPrologueLine(lines[start], style)) {
    prologue.push(lines[start]);
    start += 1;
  }

  const first = lines[start] ?? "";
  if (!isMarkerLine(first, style)) return text;

  let next = start + 1;
  const second = lines[next] ?? "";
  if (second.includes("Synced by graft.")) {
    next += 1;
  }

  const rebuilt = [...prologue, ...lines.slice(next)].join(eol);
  return hasBom ? `\uFEFF${rebuilt}` : rebuilt;
}

/**
 * Prepends a 2-line AI-agent and human readable provenance header.
 * Never touches empty files, binary files, or JSON files.
 * Keeps BOM, shebangs, <?xml ...?>, <!DOCTYPE ...>, and @charset on line 1.
 */
export function stampProvenanceHeader(text, relPath, meta) {
  const style = commentStyleForFile(relPath);
  if (!style || text.length === 0) return text;

  const clean = stripProvenanceHeader(text, relPath);
  if (clean.length === 0) return clean;

  const hasBom = clean.startsWith("\uFEFF");
  const body = hasBom ? clean.slice(1) : clean;
  if (body.length === 0) return clean;

  const eol = detectEol(body);
  const lines = body.split(/\r?\n/);

  let start = 0;
  const prologue = [];
  while (start < lines.length && isProtectedPrologueLine(lines[start], style)) {
    prologue.push(lines[start]);
    start += 1;
  }

  const shortSha = (meta.commit || "local").slice(0, 10);
  const sourceRef = `${meta.repo}:${meta.sourceRelPath}@${shortSha}`;

  let headerLines;
  if (style === "line") {
    headerLines = [`// ${MARKER_PREFIX}${sourceRef}`, `// ${HINT_PREFIX}`];
  } else if (style === "dash") {
    headerLines = [`-- ${MARKER_PREFIX}${sourceRef}`, `-- ${HINT_PREFIX}`];
  } else if (style === "block") {
    headerLines = [`/* ${MARKER_PREFIX}${sourceRef} */`, `/* ${HINT_PREFIX} */`];
  } else if (style === "hash") {
    headerLines = [`# ${MARKER_PREFIX}${sourceRef}`, `# ${HINT_PREFIX}`];
  } else {
    headerLines = [`<!-- ${MARKER_PREFIX}${sourceRef} -->`, `<!-- ${HINT_PREFIX} -->`];
  }

  const rebuilt = [...prologue, ...headerLines, ...lines.slice(start)].join(eol);
  return hasBom ? `\uFEFF${rebuilt}` : rebuilt;
}

/**
 * Computes a deterministic cross-platform SHA-256 hash of a file's canonical content.
 * For text files: strips provenance header AND normalizes CRLF -> LF so Windows and
 * macOS/Linux always agree on identical source content.
 */
export function hashCanonicalBuffer(buf, relPath) {
  const hash = createHash("sha256");
  if (isBinaryBuffer(buf)) {
    hash.update(buf);
  } else {
    const clean = stripProvenanceHeader(buf.toString("utf8"), relPath).replace(/\r\n/g, "\n");
    hash.update(clean, "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Returns true if a non-binary buffer contains unresolved Git 3-way conflict markers.
 */
export function hasConflictMarkers(buf) {
  if (!buf || isBinaryBuffer(buf)) return false;
  const text = buf.toString("utf8");
  const hasStart = /^<{7}\s/m.test(text);
  const hasSep = /^={7}\r?$/m.test(text);
  const hasEnd = /^>{7}\s/m.test(text);
  return hasStart && hasSep && hasEnd;
}
