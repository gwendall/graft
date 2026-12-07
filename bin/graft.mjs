#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { isLocalRepoPath } from "../src/files.mjs";
import {
  addMount,
  checkMounts,
  doctorMounts,
  findProjectRoot,
  linkRepo,
  listLinks,
  pullMount,
  pushMount,
  reconcileMounts,
  removeMount,
  unlinkRepo,
  watchMounts,
} from "../src/index.mjs";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function printHelp() {
  console.log(`graft v${VERSION} - Network-first source-synced vendoring across Git repos (zero local clone required)

Usage:
  graft add <name> --repo <owner/repo> --from <path> --to <path> [--local <dir>] [--ref <branch|tag|sha>] [--mode <both|pull>] [--include <glob>] [--exclude <glob>] [--fork <glob>] [--no-header] [--from-local] [--save-local] [--force]
  graft remove <name> [--delete-files]
  graft pull [name] [--force] [--no-fetch] [--from-local] [--json] [--local <dir>]
  graft push [name] [--branch <name>] [--commit <msg>] [--remote] [--force-push] [--dry-run] [--force] [--json] [--local <dir>]
  graft reconcile [name] [--mode <both|pull|push>] [--branch-prefix <prefix>] [--commit <msg>] [--remote] [--allow-deletes] [--verify <cmd>] [--dry-run] [--no-fetch] [--force] [--json] [--local <dir>]
  graft watch [name] [--force] [--poll [ms]] [--update-manifest] [--local <dir>]
  graft check [name] [--json] [--fetch] [--from-local] [--local <dir>]
  graft status [name] [--json] [--fetch] [--from-local] [--local <dir>]
  graft link <repo-or-mount> <local-path> [--project]
  graft unlink <repo-or-mount> [--project]
  graft links [--json]
  graft doctor [--fetch] [--json]

Global options:
  --cwd <dir>     Run as if invoked in <dir> (default: auto-detect nearest graft.json / Git root)
  -v, --version   Print version
  -h, --help      Print help

Examples:
  graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork "theme.ts"
  graft pull
  graft push ui-kit --branch graft/fix-composer --commit "fix(ui): polish keyboard" --remote
  graft reconcile --remote --verify "pnpm test" --json
  graft check --json
  graft doctor
  graft link acme/design-system ~/code/design-system   # optional local dev accelerator
  graft watch                                          # optional <50ms local mirror`);
}

const BOOLEAN_FLAGS = new Set([
  "version",
  "help",
  "force",
  "force-push",
  "allow-deletes",
  "no-fetch",
  "no-header",
  "save-local",
  "from-local",
  "remote",
  "dry-run",
  "json",
  "fetch",
  "update-manifest",
  "project",
  "delete-files",
]);

const REPEATABLE_VALUE_FLAGS = new Set(["include", "exclude", "fork"]);

const VALUE_FLAGS = new Set([
  "cwd",
  "repo",
  "local",
  "from",
  "to",
  "ref",
  "include",
  "exclude",
  "fork",
  "branch",
  "branch-prefix",
  "commit",
  "mode",
  "verify",
]);

const COMMAND_ALLOWED_FLAGS = {
  add: new Set(["cwd", "repo", "local", "from", "to", "ref", "mode", "include", "exclude", "fork", "no-header", "save-local", "from-local", "force", "help"]),
  remove: new Set(["cwd", "delete-files", "help"]),
  rm: new Set(["cwd", "delete-files", "help"]),
  pull: new Set(["cwd", "force", "no-fetch", "from-local", "json", "local", "help"]),
  push: new Set(["cwd", "branch", "commit", "remote", "force-push", "dry-run", "force", "json", "local", "help"]),
  upstream: new Set(["cwd", "branch", "commit", "remote", "force-push", "dry-run", "force", "json", "local", "help"]),
  reconcile: new Set(["cwd", "mode", "branch-prefix", "commit", "remote", "force-push", "allow-deletes", "dry-run", "no-fetch", "force", "verify", "json", "local", "help"]),
  watch: new Set(["cwd", "force", "poll", "update-manifest", "local", "help"]),
  check: new Set(["cwd", "json", "fetch", "from-local", "local", "help"]),
  status: new Set(["cwd", "json", "fetch", "from-local", "local", "help"]),
  link: new Set(["cwd", "project", "help"]),
  unlink: new Set(["cwd", "project", "help"]),
  links: new Set(["cwd", "json", "help"]),
  doctor: new Set(["cwd", "fetch", "json", "help"]),
};

function parseFlags(argv) {
  const positional = [];
  const flags = Object.create(null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-v") {
      flags.version = true;
      continue;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      throw new Error(`Unknown short option "${arg}". Run \`graft --help\` to see valid options.`);
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          if (flags[key] !== undefined) {
            throw new Error(`Option --${key} cannot be specified more than once.`);
          }
          const lower = val.toLowerCase();
          if (lower === "true" || lower === "1") {
            flags[key] = true;
          } else if (lower === "false" || lower === "0") {
            flags[key] = false;
          } else {
            throw new Error(`Option --${key} is a boolean flag (expected true or false, got "${val}").`);
          }
          continue;
        }
        if (VALUE_FLAGS.has(key) && val.length === 0) {
          throw new Error(`Option --${key} requires a non-empty value.`);
        }
        if (flags[key] !== undefined) {
          if (!REPEATABLE_VALUE_FLAGS.has(key)) {
            throw new Error(`Option --${key} cannot be specified more than once.`);
          }
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], val] : [flags[key], val];
        } else {
          flags[key] = val;
        }
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Option --${key} requires a value.`);
        }
        if (next.length === 0) {
          throw new Error(`Option --${key} requires a non-empty value.`);
        }
        if (flags[key] !== undefined) {
          if (!REPEATABLE_VALUE_FLAGS.has(key)) {
            throw new Error(`Option --${key} cannot be specified more than once.`);
          }
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], next] : [flags[key], next];
        } else {
          flags[key] = next;
        }
        i += 1;
        continue;
      }
      if (key === "poll") {
        const next = argv[i + 1];
        if (next && /^\d+$/.test(next)) {
          flags.poll = next;
          i += 1;
        } else {
          flags.poll = true;
        }
        continue;
      }
      // Record unknown flag so command validator produces a crisp error
      flags[key] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const COMMAND_MAX_POSITIONAL = {
  add: 1,
  remove: 1,
  rm: 1,
  pull: 1,
  push: 1,
  upstream: 1,
  reconcile: 1,
  watch: 1,
  check: 1,
  status: 1,
  link: 2,
  unlink: 1,
  links: 0,
  doctor: 0,
};

function validateCommandFlags(cmd, flags, extraPositional = []) {
  const allowed = Object.hasOwn(COMMAND_ALLOWED_FLAGS, cmd) ? COMMAND_ALLOWED_FLAGS[cmd] : null;
  if (allowed) {
    for (const key of Object.keys(flags)) {
      if (!allowed.has(key)) {
        throw new Error(`Unknown option "--${key}" for \`graft ${cmd}\`. Run \`graft --help\` to see valid options.`);
      }
    }
  }
  if (Object.hasOwn(COMMAND_MAX_POSITIONAL, cmd) && extraPositional.length > COMMAND_MAX_POSITIONAL[cmd]) {
    const unexpected = extraPositional.slice(COMMAND_MAX_POSITIONAL[cmd]).join(", ");
    throw new Error(`Unexpected extra argument(s) for \`graft ${cmd}\`: ${unexpected}. Run \`graft --help\` for usage.`);
  }
}

function toArray(val) {
  if (!val || val === true) return undefined;
  return Array.isArray(val) ? val : [val];
}

function resolveCommandRoot(flags, { preferGitRoot = false } = {}) {
  let startDir;
  if (flags.cwd) {
    startDir = path.resolve(String(flags.cwd));
    if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
      throw new Error(`--cwd path does not exist or is not a directory: ${startDir}`);
    }
  } else {
    startDir = process.cwd();
  }
  const { root, hasManifest } = findProjectRoot(startDir, { preferGitRoot });
  return { cwd: root, hasManifest };
}

function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];

  if (flags.version || cmd === "version") {
    console.log(VERSION);
    process.exit(0);
  }
  if (!cmd) {
    const unknownTop = Object.keys(flags).filter((k) => k !== "help" && k !== "version" && k !== "json");
    if (unknownTop.length > 0) {
      throw new Error(`Unknown option "--${unknownTop[0]}". Run \`graft --help\` to see valid options.`);
    }
    printHelp();
    process.exit(0);
  }
  if (cmd === "help" || flags.help) {
    printHelp();
    process.exit(0);
  }

  validateCommandFlags(cmd, flags, positional.slice(1));
  const invokeCwd = flags.cwd ? path.resolve(String(flags.cwd)) : process.cwd();
  const localOverride = typeof flags.local === "string" ? path.resolve(invokeCwd, flags.local) : null;

  if (cmd === "add") {
    const { cwd } = resolveCommandRoot(flags, { preferGitRoot: true });
    const name = positional[1];
    const rawRepo = typeof flags.repo === "string" ? flags.repo : undefined;
    const resolvedRepoArg = rawRepo && isLocalRepoPath(rawRepo) ? path.resolve(invokeCwd, rawRepo) : rawRepo;
    const results = addMount(cwd, {
      name,
      repo: resolvedRepoArg,
      local: localOverride ?? undefined,
      from: typeof flags.from === "string" ? flags.from : undefined,
      to: typeof flags.to === "string" ? flags.to : undefined,
      ref: typeof flags.ref === "string" ? flags.ref : undefined,
      include: toArray(flags.include),
      exclude: toArray(flags.exclude),
      forked: toArray(flags.fork),
      mode: typeof flags.mode === "string" ? flags.mode : undefined,
      header: !flags["no-header"],
      saveLocal: Boolean(flags["save-local"]),
      fromLocal: Boolean(flags["from-local"]),
      force: Boolean(flags.force),
    });
    let hadConflicts = false;
    for (const r of results) {
      console.log(`graft add ${r.name}: ${r.updated.length} files synced @ ${r.commit.slice(0, 10)} (${r.resolvedVia})`);
      if (r.conflicts.length > 0) {
        hadConflicts = true;
        console.log(`  CONFLICTS: ${r.conflicts.join(", ")}`);
      }
      if (r.sourceNote) console.log(`  note: ${r.sourceNote}`);
    }
    if (hadConflicts) process.exit(2);
    return;
  }

  if (cmd === "remove" || cmd === "rm") {
    const { cwd } = resolveCommandRoot(flags);
    const name = positional[1];
    if (!name) {
      throw new Error("Missing mount name. Usage: `graft remove <name> [--delete-files]`");
    }
    const res = removeMount(cwd, name, { deleteFiles: Boolean(flags["delete-files"]) });
    console.log(
      `graft remove ${res.name}: unregistered from graft.json${res.deletedFiles ? ` (${res.deletedFiles} files deleted)` : " (files kept in repo)"}`,
    );
    return;
  }

  if (cmd === "link") {
    const { cwd } = resolveCommandRoot(flags);
    const target = positional[1];
    const rawLocal = positional[2];
    if (!target || !rawLocal) {
      throw new Error("Missing arguments. Usage: `graft link <repo-or-mount> <local-path> [--project]`");
    }
    const localPath = path.resolve(invokeCwd, rawLocal);
    const res = linkRepo(target, localPath, { cwd, projectLocal: Boolean(flags.project) });
    console.log(`graft link [${res.scope}]: ${res.key} -> ${res.path}`);
    if (res.warning) console.warn(`  WARN: ${res.warning}`);
    return;
  }

  if (cmd === "unlink") {
    const { cwd } = resolveCommandRoot(flags);
    const target = positional[1];
    if (!target) {
      throw new Error("Missing argument. Usage: `graft unlink <repo-or-mount> [--project]`");
    }
    const res = unlinkRepo(target, { cwd, projectLocal: Boolean(flags.project) });
    console.log(`graft unlink [${res.scope}]: ${res.key} (${res.removed ? "removed" : "not found"})`);
    return;
  }

  if (cmd === "links") {
    const { cwd } = resolveCommandRoot(flags);
    const res = listLinks({ cwd });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Machine links (${res.configPath}):`);
    if (res.machine.length === 0) console.log("  (none)");
    for (const l of res.machine) {
      console.log(`  ${l.repo} -> ${l.path}${l.exists ? "" : " [MISSING]"}`);
    }
    if (res.projectLocal.length > 0) {
      console.log("Project-local links (.graft.local.json):");
      for (const l of res.projectLocal) {
        console.log(`  ${l.mount} -> ${l.path}${l.exists ? "" : " [MISSING]"}`);
      }
    }
    return;
  }

  if (cmd === "pull") {
    const { cwd, hasManifest } = resolveCommandRoot(flags);
    if (!hasManifest) {
      if (flags.json) {
        console.log("[]");
      } else {
        console.log(`No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
      }
      return;
    }
    const name = positional[1];
    const results = pullMount(cwd, name, {
      fetchRemote: !flags["no-fetch"],
      force: Boolean(flags.force),
      fromLocal: Boolean(flags["from-local"]),
      localOverride,
    });
    const hasConflicts = results.some((r) => r.conflicts.length > 0);
    if (flags.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        console.log(
          `graft pull ${r.name} @ ${r.commit.slice(0, 10)} (${r.resolvedVia}): updated=${r.updated.length} merged=${r.merged.length} conflicts=${r.conflicts.length} keptLocal=${r.keptLocal.length} removed=${r.removed.length}`,
        );
        if (r.sourceNote) console.log(`  note: ${r.sourceNote}`);
        if (r.keptLocal.length > 0) console.log(`  kept local: ${r.keptLocal.join(", ")}`);
        for (const c of r.conflicts) {
          console.error(`  CONFLICT: ${c}`);
        }
      }
    }
    if (hasConflicts) process.exit(2);
    return;
  }

  if (cmd === "push" || cmd === "upstream") {
    const { cwd, hasManifest } = resolveCommandRoot(flags);
    if (!hasManifest) {
      if (flags.json) {
        console.log("[]");
      } else {
        console.log(`No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
      }
      return;
    }
    const name = positional[1];
    const results = pushMount(cwd, name, {
      branch: typeof flags.branch === "string" ? flags.branch : null,
      commitMessage: typeof flags.commit === "string" ? flags.commit : null,
      dryRun: Boolean(flags["dry-run"]),
      remote: Boolean(flags.remote),
      forcePush: Boolean(flags["force-push"]),
      force: Boolean(flags.force),
      localOverride,
    });
    if (flags.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const r of results) {
        const total = r.pushed.length + r.added.length + r.deleted.length;
        if (total === 0) {
          console.log(`graft push ${r.name}: nothing to push (in sync)`);
        } else {
          const parts = [
            `modified=${r.pushed.length}`,
            `added=${r.added.length}`,
            `deleted=${r.deleted.length}`,
          ];
          if (r.branch) parts.push(`branch=${r.branch}`);
          if (r.isolatedWorktree) parts.push("worktree=isolated");
          if (r.remotePushed) parts.push("remote=pushed");
          else if (r.remoteUpToDate) parts.push("remote=up-to-date");
          console.log(`graft push ${r.name}${r.dryRun ? " (dry-run)" : ""}: ${parts.join(" ")}`);
          if (r.prUrl) console.log(`  open PR: ${r.prUrl}`);
        }
      }
    }
    return;
  }

  if (cmd === "reconcile") {
    const { cwd, hasManifest } = resolveCommandRoot(flags);
    if (!hasManifest) {
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              exitCode: 0,
              mode: typeof flags.mode === "string" ? flags.mode : "both",
              dryRun: Boolean(flags["dry-run"]),
              changedLocal: false,
              pushedUpstream: false,
              hasConflicts: false,
              hasErrors: false,
              mounts: [],
              verification: null,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
      }
      return;
    }
    const name = positional[1] ?? null;
    const wantRemote = Boolean(flags.remote);
    const report = reconcileMounts(cwd, name, {
      mode: typeof flags.mode === "string" ? flags.mode : "both",
      branchPrefix: typeof flags["branch-prefix"] === "string" ? flags["branch-prefix"] : "graft/reconcile",
      commitMessage: typeof flags.commit === "string" ? flags.commit : null,
      remote: wantRemote,
      forcePush: flags["force-push"] !== undefined ? Boolean(flags["force-push"]) : wantRemote,
      allowDeletes: Boolean(flags["allow-deletes"]),
      dryRun: Boolean(flags["dry-run"]),
      fetchRemote: !flags["no-fetch"],
      force: Boolean(flags.force),
      verify: typeof flags.verify === "string" ? flags.verify : null,
      localOverride,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const m of report.mounts) {
        const detail = [];
        detail.push(`${m.initialState} -> ${m.action}`);
        if (m.pull) {
          detail.push(`pull(updated=${m.pull.updated.length},merged=${m.pull.merged.length},conflicts=${m.pull.conflicts.length})`);
        }
        if (m.push) {
          const remoteTag = m.push.remotePushed ? ",remote=pushed" : m.push.remoteUpToDate ? ",remote=up-to-date" : "";
          detail.push(`push(branch=${m.push.branch || "local"}${remoteTag})`);
        }
        if (m.reason) detail.push(m.reason);
        console.log(`graft reconcile ${m.name}: ${detail.join(" | ")}`);
        if (m.push?.prUrl) console.log(`  PR: ${m.push.prUrl}`);
        for (const c of m.conflicts) console.error(`  CONFLICT: ${c}`);
        if (m.error) console.error(`  ERROR: ${m.error}`);
      }
      if (report.verification) {
        console.log(
          `graft reconcile verify (${report.verification.command}): ${report.verification.ok ? "PASSED" : `FAILED (exit ${report.verification.exitCode})`}`,
        );
      }
    }
    if (report.exitCode !== 0) process.exit(report.exitCode);
    return;
  }

  if (cmd === "check" || cmd === "status") {
    const { cwd, hasManifest } = resolveCommandRoot(flags);
    if (!hasManifest) {
      if (flags.json) {
        console.log("[]");
      } else {
        console.log(`No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
      }
      return;
    }
    const name = positional[1] ?? null;
    const report = checkMounts(cwd, {
      mountName: name,
      fetchRemote: Boolean(flags.fetch),
      fromLocal: Boolean(flags["from-local"]),
      localOverride,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const r of report) {
        console.log(
          `${r.name}: ${r.state} (${r.to} <- ${r.repo}:${r.from}@${(r.lockedCommit || "none").slice(0, 8)} via ${r.resolvedVia || "offline"})`,
        );
        if (r.sourceNote) console.log(`  note: ${r.sourceNote}`);
        if (r.sourceError) console.log(`  source error: ${r.sourceError}`);
        if (r.localConflicted.length) console.log(`  local conflicted: ${r.localConflicted.join(", ")}`);
        if (r.localModified.length) console.log(`  local modified: ${r.localModified.join(", ")}`);
        if (r.localAdded.length) console.log(`  local added: ${r.localAdded.join(", ")}`);
        if (r.localMissing.length) console.log(`  local missing: ${r.localMissing.join(", ")}`);
        if (r.localForked?.length) console.log(`  local forked: ${r.localForked.join(", ")}`);
        if (r.upstreamChanged.length) console.log(`  upstream changed: ${r.upstreamChanged.join(", ")}`);
        if (r.upstreamAdded.length) console.log(`  upstream added: ${r.upstreamAdded.join(", ")}`);
        if (r.upstreamDeleted.length) console.log(`  upstream deleted: ${r.upstreamDeleted.join(", ")}`);
      }
    }
    if (cmd === "check" && report.some((r) => r.state !== "in-sync")) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "doctor") {
    const { cwd } = resolveCommandRoot(flags);
    const report = doctorMounts(cwd, { fetchRemote: Boolean(flags.fetch) });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`graft doctor v${VERSION} (${report.environment.platform}/${report.environment.arch}, Node ${report.environment.node}, ${report.environment.git || "git MISSING"})`);
      console.log(`Mounts: ${report.mounts.length} | Machine links: ${report.links.machine.length} | Project links: ${report.links.projectLocal.length}`);
      for (const m of report.mounts) {
        console.log(`  - ${m.name}: ${m.state} (via ${m.resolvedVia || "offline"}, ref=${m.ref})`);
      }
      for (const w of report.warnings) {
        console.warn(`  WARN: ${w}`);
      }
      for (const e of report.errors) {
        console.error(`  ERROR: ${e}`);
      }
      if (report.ok && report.warnings.length === 0) {
        console.log("All checks passed.");
      }
    }
    if (!report.ok) process.exit(1);
    return;
  }

  if (cmd === "watch") {
    const { cwd } = resolveCommandRoot(flags);
    const name = positional[1] ?? null;
    let pollIntervalMs = 0;
    if (flags.poll === true) {
      pollIntervalMs = 350;
    } else if (flags.poll === false || flags.poll === undefined) {
      pollIntervalMs = 0;
    } else if (typeof flags.poll === "string") {
      const lower = flags.poll.trim().toLowerCase();
      if (lower === "") {
        throw new Error(`Invalid --poll value "" (expected milliseconds >= 0, or true/false).`);
      } else if (lower === "false") {
        pollIntervalMs = 0;
      } else if (lower === "true") {
        pollIntervalMs = 350;
      } else {
        const parsed = Number(lower);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error(`Invalid --poll value "${flags.poll}" (expected milliseconds >= 0, or true/false).`);
        }
        pollIntervalMs = parsed === 0 ? 0 : Math.max(50, parsed);
      }
    }
    const handle = watchMounts(cwd, {
      mountName: name,
      force: Boolean(flags.force),
      updateManifest: Boolean(flags["update-manifest"]),
      pollIntervalMs,
      localOverride,
      onEvent(ev) {
        if (ev.type === "watching") {
          console.log(`graft watch [${ev.mount}] (${ev.mode}, via ${ev.resolvedVia}): ${ev.srcRoot} -> ${ev.dstRoot}`);
        } else if (ev.type === "synced") {
          console.log(`  synced [${ev.mount}] ${ev.file}`);
        } else if (ev.type === "removed") {
          console.log(`  removed [${ev.mount}] ${ev.file}`);
        } else if (ev.type === "skipped-dirty") {
          console.warn(`  skipped [${ev.mount}] ${ev.file} (local edits detected; run graft push or --force)`);
        } else if (ev.type === "source-missing") {
          console.warn(`  paused [${ev.mount}] source directory missing (${ev.srcRoot}); keeping local files intact`);
        } else if (ev.type === "source-restored") {
          console.log(`  resumed [${ev.mount}] source directory restored (${ev.srcRoot})`);
        } else if (ev.type === "manifest-deferred") {
          console.log(`  note [${ev.mount}] upstream has uncommitted Git edits; graft.json will update once committed`);
        } else if (ev.type === "error") {
          const msg = ev.error instanceof Error ? ev.error.message : String(ev.error);
          console.error(`  error [${ev.mount}] ${ev.file}: ${msg}`);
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

  console.error(`Unknown command: ${cmd}. Run \`graft --help\` to see available commands.`);
  process.exit(1);
}

try {
  main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  const wantsJson = process.argv.some((a) => {
    const l = a.toLowerCase();
    return l === "--json" || l === "--json=true" || l === "--json=1";
  });
  if (wantsJson) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(`graft error: ${message}`);
  }
  process.exit(1);
}
