/**
 * Minimal, zero-dependency 2026 CLI design system for graft.
 * Strictly respects NO_COLOR, FORCE_COLOR, TERM=dumb, and TTY detection.
 * Uses clean Unicode glyphs + Clack-style vertical tree connectors (├─ / └─)
 * with automatic ASCII fallback on non-UTF-8 terminals.
 */

export interface TreeEntry {
  icon: string;
  label: string;
  detail?: string;
}

export function isColorEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0" && process.env.FORCE_COLOR !== "") {
    return true;
  }
  if (process.env.TERM === "dumb") return false;
  return Boolean(stream?.isTTY);
}

export function isUnicodeEnabled(): boolean {
  if (process.env.TERM === "dumb") return false;
  if (process.platform === "win32") {
    return Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM === "vscode" || process.env.ConEmuTask);
  }
  return true;
}

export function createStyler(stream: { isTTY?: boolean } = process.stdout) {
  const color = isColorEnabled(stream);
  const unicode = isUnicodeEnabled();

  const wrap = (open: string, close: string) => (text: unknown): string =>
    color ? `\x1b[${open}m${text}\x1b[${close}m` : String(text);

  const c = {
    enabled: color,
    unicode,
    bold: wrap("1", "22"),
    dim: wrap("2", "22"),
    red: wrap("31", "39"),
    green: wrap("32", "39"),
    yellow: wrap("33", "39"),
    blue: wrap("34", "39"),
    magenta: wrap("35", "39"),
    cyan: wrap("36", "39"),
    gray: wrap("90", "39"),
  };

  const g = unicode
    ? {
        ok: "✓",
        fail: "✗",
        warn: "⚠",
        info: "◆",
        fork: "◇",
        watch: "◉",
        up: "↑",
        down: "↓",
        merge: "⇄",
        add: "+",
        del: "−",
        mod: "~",
        link: "↗",
        arrowR: "→",
        arrowL: "←",
        branch: "├─",
        last: "└─",
        dot: "·",
      }
    : {
        ok: "+",
        fail: "x",
        warn: "!",
        info: "*",
        fork: "o",
        watch: "*",
        up: "^",
        down: "v",
        merge: "~",
        add: "+",
        del: "-",
        mod: "~",
        link: "->",
        arrowR: "->",
        arrowL: "<-",
        branch: "|-",
        last: "`-",
        dot: "|",
      };

  /**
   * Renders a Clack-style aligned tree of child rows.
   * Each entry: `{ icon: string, label: string, detail?: string }`.
   */
  function formatTree(
    entries: TreeEntry[],
    { indent = "  ", maxItems = 12 }: { indent?: string; maxItems?: number } = {},
  ): string[] {
    if (!entries || entries.length === 0) return [];
    let visible = entries;
    let hiddenCount = 0;
    if (entries.length > maxItems) {
      visible = entries.slice(0, maxItems - 1);
      hiddenCount = entries.length - visible.length;
    }

    const stripAnsi = (s: unknown): string => String(s).replace(/\x1b\[[0-9;]*m/g, "");
    const maxLabelLen = visible.reduce((m, e) => (e.detail ? Math.max(m, stripAnsi(e.label).length) : m), 0);

    const rows: string[] = [];
    const totalRows = visible.length + (hiddenCount > 0 ? 1 : 0);
    visible.forEach((entry, idx) => {
      const connector = c.dim(idx === totalRows - 1 ? g.last : g.branch);
      if (entry.detail) {
        const pad = " ".repeat(Math.max(2, maxLabelLen - stripAnsi(entry.label).length + 2));
        rows.push(`${indent}${connector} ${entry.icon} ${entry.label}${pad}${c.dim(entry.detail)}`);
      } else {
        rows.push(`${indent}${connector} ${entry.icon} ${entry.label}`);
      }
    });
    if (hiddenCount > 0) {
      rows.push(`${indent}${c.dim(g.last)} ${c.dim(`… and ${hiddenCount} more`)}`);
    }
    return rows;
  }

  function stateBadge(state: string): { icon: string; text: string } {
    switch (state) {
      case "in-sync":
        return { icon: c.green(g.ok), text: c.green("in-sync") };
      case "local-clean":
        return { icon: c.dim(g.ok), text: c.dim("local-clean") };
      case "behind":
        return { icon: c.cyan(g.down), text: c.cyan("behind") };
      case "local-edits":
        return { icon: c.yellow(g.mod), text: c.yellow("local-edits") };
      case "diverged":
        return { icon: c.yellow(g.info), text: c.yellow("diverged") };
      case "conflicted":
        return { icon: c.red(g.fail), text: c.red("conflicted") };
      case "broken":
      case "source-error":
        return { icon: c.red(g.fail), text: c.red(state) };
      default:
        return { icon: c.dim(g.info), text: state };
    }
  }

  return { c, g, formatTree, stateBadge };
}
