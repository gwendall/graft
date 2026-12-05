#!/usr/bin/env node

import { addMount, checkMounts, pullMount, pushMount, watchMounts } from "../src/index.mjs";

const VERSION = "0.1.0";

function printHelp() {
  console.log(`graft v${VERSION} - Source-synced vendoring across Git repos

Usage:
  graft add <name> --repo <owner/repo> --from <path> --to <path> [--local <dir>] [--ref <branch>] [--exclude <glob>] [--no-header]
  graft pull [name] [--force] [--no-fetch]
  graft push [name] [--branch <name>] [--commit <msg>] [--dry-run]
  graft watch [name] [--force]
  graft check [name] [--json] [--fetch]
  graft status [name] [--json]

Examples:
  graft add ui-kit --repo acme/design-system --local ../design-system --from packages/ui/src --to src/vendor/ui-kit
  graft watch
  graft pull
  graft push --branch graft/fix-composer --commit "fix(composer): polish keyboard transition"
  graft check --json`);
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        if (flags[key] !== undefined) {
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], next] : [flags[key], next];
        } else {
          flags[key] = next;
        }
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function toArray(val) {
  if (!val || val === true) return undefined;
  return Array.isArray(val) ? val : [val];
}

function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  const cwd = flags.cwd ? String(flags.cwd) : process.cwd();

  if (flags.version || cmd === "version") {
    console.log(VERSION);
    process.exit(0);
  }
  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    process.exit(0);
  }

  if (cmd === "add") {
    const name = positional[1];
    const results = addMount(cwd, {
      name,
      repo: typeof flags.repo === "string" ? flags.repo : undefined,
      local: typeof flags.local === "string" ? flags.local : undefined,
      from: typeof flags.from === "string" ? flags.from : undefined,
      to: typeof flags.to === "string" ? flags.to : undefined,
      ref: typeof flags.ref === "string" ? flags.ref : "main",
      include: toArray(flags.include),
      exclude: toArray(flags.exclude),
      header: !flags["no-header"],
    });
    for (const r of results) {
      console.log(`graft add ${r.name}: ${r.updated.length} files synced @ ${r.commit.slice(0, 10)}`);
    }
    return;
  }

  if (cmd === "pull") {
    const name = positional[1];
    const results = pullMount(cwd, name, {
      fetchRemote: !flags["no-fetch"],
      force: Boolean(flags.force),
    });
    let hasConflicts = false;
    for (const r of results) {
      if (r.conflicts.length > 0) hasConflicts = true;
      console.log(
        `graft pull ${r.name} @ ${r.commit.slice(0, 10)}: updated=${r.updated.length} merged=${r.merged.length} conflicts=${r.conflicts.length} keptLocal=${r.keptLocal.length} removed=${r.removed.length}`,
      );
      for (const c of r.conflicts) {
        console.error(`  CONFLICT: ${c}`);
      }
    }
    if (hasConflicts) process.exit(2);
    return;
  }

  if (cmd === "push" || cmd === "upstream") {
    const name = positional[1];
    const results = pushMount(cwd, name, {
      branch: typeof flags.branch === "string" ? flags.branch : null,
      commitMessage: typeof flags.commit === "string" ? flags.commit : null,
      dryRun: Boolean(flags["dry-run"]),
    });
    for (const r of results) {
      const total = r.pushed.length + r.added.length + r.deleted.length;
      if (total === 0) {
        console.log(`graft push ${r.name}: nothing to push (in sync)`);
      } else {
        console.log(
          `graft push ${r.name}${r.dryRun ? " (dry-run)" : ""}: modified=${r.pushed.length} added=${r.added.length} deleted=${r.deleted.length}${r.branch ? ` branch=${r.branch}` : ""}`,
        );
      }
    }
    return;
  }

  if (cmd === "check" || cmd === "status") {
    const name = positional[1] ?? null;
    const report = checkMounts(cwd, {
      mountName: name,
      fetchRemote: Boolean(flags.fetch),
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const r of report) {
        console.log(
          `${r.name}: ${r.state} (${r.to} <- ${r.repo}:${r.from}@${(r.lockedCommit || "none").slice(0, 8)})`,
        );
        if (r.localModified.length) console.log(`  local modified: ${r.localModified.join(", ")}`);
        if (r.localAdded.length) console.log(`  local added: ${r.localAdded.join(", ")}`);
        if (r.upstreamChanged.length) console.log(`  upstream changed: ${r.upstreamChanged.join(", ")}`);
        if (r.upstreamAdded.length) console.log(`  upstream added: ${r.upstreamAdded.join(", ")}`);
      }
    }
    if (cmd === "check" && report.some((r) => r.state !== "in-sync")) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "watch") {
    const name = positional[1] ?? null;
    const handle = watchMounts(cwd, {
      mountName: name,
      force: Boolean(flags.force),
      onEvent(ev) {
        if (ev.type === "watching") {
          console.log(`graft watch [${ev.mount}]: ${ev.srcRoot} -> ${ev.dstRoot}`);
        } else if (ev.type === "synced") {
          console.log(`  synced [${ev.mount}] ${ev.file}`);
        } else if (ev.type === "removed") {
          console.log(`  removed [${ev.mount}] ${ev.file}`);
        } else if (ev.type === "skipped-dirty") {
          console.warn(`  skipped [${ev.mount}] ${ev.file} (local edits detected; run graft push or --force)`);
        } else if (ev.type === "error") {
          console.error(`  error [${ev.mount}] ${ev.file}:`, ev.error);
        }
      },
    });
    const stop = () => {
      handle.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

try {
  main();
} catch (err) {
  console.error(`graft error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
