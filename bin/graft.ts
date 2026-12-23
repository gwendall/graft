#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { isLocalRepoPath } from "../src/files.js";
import { createStyler, type TreeEntry } from "../src/ui.js";
import {
  addMount,
  checkMounts,
  cleanCache,
  doctorMounts,
  findProjectRoot,
  fixDoctorIssues,
  formatBytes,
  initCiWorkflow,
  inspectCache,
  linkRepo,
  listLinks,
  pullMount,
  pushMount,
  reconcileMounts,
  removeMount,
  scanFleetDoctor,
  unlinkRepo,
  watchMounts,
  type InitCiWorkflowType,
  type ReconcileMode,
} from "../src/index.js";

const PKG_URL = fs.existsSync(new URL("../../package.json", import.meta.url))
  ? new URL("../../package.json", import.meta.url)
  : new URL("../package.json", import.meta.url);
const VERSION: string = (JSON.parse(fs.readFileSync(PKG_URL, "utf8")) as { version: string }).version;
const ui = createStyler(process.stdout);
const uiErr = createStyler(process.stderr);

function printHelp(): void {
  const { c, g } = ui;
  const cmd = (name: string, args: string): string => `  ${c.bold(c.cyan(`graft ${name}`))} ${args}`;
  console.log(`${c.bold(`graft`)} ${c.dim(`v${VERSION}`)} ${c.dim(g.dot)} Network-first source-synced vendoring across Git repos ${c.dim("(zero local clone required)")}

${c.bold("Usage")}
${cmd("add", "<name> --repo <owner/repo> --from <path> --to <path> [--ref <ref>] [--fork <glob>] [--exclude <glob>] [--mode <both|pull>] [--local <dir>]")}
${cmd("pull", "[name] [--force] [--no-fetch] [--from-local] [--json] [--local <dir>]")}
${cmd("push", "[name] [--branch <name>] [--commit <msg>] [--remote] [--force-push] [--dry-run] [--force] [--json]")}
${cmd("reconcile", "[name] [--mode <both|pull|push>] [--branch-prefix <prefix>] [--remote] [--verify <cmd>] [--pr-body <file>] [--allow-deletes] [--dry-run] [--json]")}
${cmd("status", "[name] [--json] [--fetch] [--from-local] [--local <dir>]")}
${cmd("check", "[name] [--json] [--fetch] [--from-local] [--local <dir>]")}
${cmd("watch", "[name] [--poll [ms]] [--update-manifest] [--force] [--local <dir>]")}
${cmd("link", "<repo-or-mount> <local-path> [--project]")}
${cmd("unlink", "<repo-or-mount> [--project]")}
${cmd("links", "[--json]")}
${cmd("remove", "<name> [--delete-files]")}
${cmd("cache", "[info|clean] [repo-or-key] [--json]")}
${cmd("doctor", "[--fetch] [--github] [--fix] [--pin-major] [--scan <dir>] [--json]")}
${cmd("init", "ci [--type <reconcile|fanout>] [--pin-major] [--verify <cmd>] [--auto-merge] [--force] [--dry-run] [--json]")}

${c.bold("Global options")}
  ${c.cyan("--cwd <dir>")}     ${c.dim("Run as if invoked in <dir> (default: auto-detect nearest graft.json / Git root)")}
  ${c.cyan("-v, --version")}   ${c.dim("Print version")}
  ${c.cyan("-h, --help")}      ${c.dim("Print help")}

${c.bold("Examples")}
  ${c.dim("$")} graft add ui-kit --repo acme/design-system --from packages/ui/src --to src/vendor/ui-kit --fork "theme.ts"
  ${c.dim("$")} graft pull
  ${c.dim("$")} graft push ui-kit --branch graft/fix-composer --commit "fix(ui): polish keyboard" --remote
  ${c.dim("$")} graft reconcile --remote --verify "pnpm test" --json
  ${c.dim("$")} graft link acme/design-system ~/code/design-system && graft watch   ${c.dim("# optional local dev mirror")}`);
}

const BOOLEAN_FLAGS = new Set([
  "version",
  "help",
  "force",
  "force-push",
  "allow-deletes",
  "no-fetch",
  "no-header",
  "no-group-by-repo",
  "fix",
  "github",
  "pin-major",
  "auto-merge",
  "auto-merge-upstream",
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
  "pr-body",
  "scan",
  "max-depth",
  "type",
  "install",
  "token-secret",
  "ssh-key-secret",
  "mount",
]);

const COMMAND_ALLOWED_FLAGS: Record<string, Set<string>> = {
  add: new Set(["cwd", "repo", "local", "from", "to", "ref", "mode", "include", "exclude", "fork", "no-header", "save-local", "from-local", "force", "help"]),
  remove: new Set(["cwd", "delete-files", "help"]),
  rm: new Set(["cwd", "delete-files", "help"]),
  pull: new Set(["cwd", "force", "no-fetch", "from-local", "json", "local", "help"]),
  push: new Set(["cwd", "branch", "commit", "remote", "force-push", "dry-run", "force", "json", "local", "help"]),
  upstream: new Set(["cwd", "branch", "commit", "remote", "force-push", "dry-run", "force", "json", "local", "help"]),
  reconcile: new Set(["cwd", "mode", "branch-prefix", "commit", "remote", "force-push", "allow-deletes", "dry-run", "no-fetch", "no-group-by-repo", "force", "verify", "pr-body", "json", "local", "help"]),
  watch: new Set(["cwd", "force", "poll", "update-manifest", "local", "help"]),
  check: new Set(["cwd", "json", "fetch", "from-local", "local", "help"]),
  status: new Set(["cwd", "json", "fetch", "from-local", "local", "help"]),
  link: new Set(["cwd", "project", "help"]),
  unlink: new Set(["cwd", "project", "help"]),
  links: new Set(["cwd", "json", "help"]),
  cache: new Set(["cwd", "json", "help"]),
  doctor: new Set(["cwd", "fetch", "github", "fix", "pin-major", "dry-run", "scan", "max-depth", "json", "help"]),
  init: new Set(["cwd", "type", "pin-major", "verify", "install", "token-secret", "ssh-key-secret", "mount", "branch", "auto-merge", "auto-merge-upstream", "force", "dry-run", "json", "help"]),
};

type FlagValue = boolean | string | string[];
type FlagsMap = Record<string, FlagValue>;

function parseFlags(argv: string[]): { positional: string[]; flags: FlagsMap } {
  const positional: string[] = [];
  const flags: FlagsMap = Object.create(null);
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
          const prev = flags[key];
          flags[key] = Array.isArray(prev) ? [...prev, val] : [String(prev), val];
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
          const prev = flags[key];
          flags[key] = Array.isArray(prev) ? [...prev, next] : [String(prev), next];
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

const COMMAND_MAX_POSITIONAL: Record<string, number> = {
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
  cache: 2,
  doctor: 0,
};

function validateCommandFlags(cmd: string, flags: FlagsMap, extraPositional: string[] = []): void {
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

function toArray(val: FlagValue | undefined): string[] | undefined {
  if (!val || val === true) return undefined;
  return Array.isArray(val) ? val : [val];
}

function resolveCommandRoot(
  flags: FlagsMap,
  { preferGitRoot = false }: { preferGitRoot?: boolean } = {},
): { cwd: string; hasManifest: boolean } {
  let startDir: string;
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
      from: (typeof flags.from === "string" ? flags.from : undefined) as string,
      to: (typeof flags.to === "string" ? flags.to : undefined) as string,
      ref: typeof flags.ref === "string" ? flags.ref : undefined,
      include: toArray(flags.include),
      exclude: toArray(flags.exclude),
      forked: toArray(flags.fork),
      mode: (typeof flags.mode === "string" ? flags.mode : undefined) as "both" | "pull" | undefined,
      header: !flags["no-header"],
      saveLocal: Boolean(flags["save-local"]),
      fromLocal: Boolean(flags["from-local"]),
      force: Boolean(flags.force),
    });
    let hadConflicts = false;
    const { c, g, formatTree } = ui;
    for (const r of results) {
      const icon = r.conflicts.length > 0 ? c.red(g.fail) : c.green(g.ok);
      const count = `${r.updated.length} file${r.updated.length === 1 ? "" : "s"}`;
      console.log(
        `${icon} ${c.bold(r.name)}  ${c.green(`synced ${count}`)} ${c.dim(`@ ${r.commit.slice(0, 7)} (${r.resolvedVia})`)}`,
      );
      const rows = r.updated.map((f) => ({ icon: c.green(g.add), label: f }));
      if (r.sourceNote) rows.push({ icon: c.dim(g.info), label: c.dim(r.sourceNote) });
      for (const line of formatTree(rows)) console.log(line);
      if (r.conflicts.length > 0) {
        hadConflicts = true;
        for (const cf of r.conflicts) {
          console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(`CONFLICT: ${cf}`)}`);
        }
      }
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
    const { c, g } = ui;
    const detail = res.deletedFiles ? `${res.deletedFiles} files deleted` : "files kept in repo";
    console.log(`${c.green(g.ok)} ${c.bold(res.name)}  unregistered from graft.json ${c.dim(`(${detail})`)}`);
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
    const { c, g } = ui;
    console.log(`${c.green(g.ok)} ${c.bold(res.key)} ${c.dim(g.arrowR)} ${c.cyan(res.path)} ${c.dim(`(${res.scope})`)}`);
    if (res.warning) console.warn(`  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.yellow(res.warning)}`);
    return;
  }

  if (cmd === "unlink") {
    const { cwd } = resolveCommandRoot(flags);
    const target = positional[1];
    if (!target) {
      throw new Error("Missing argument. Usage: `graft unlink <repo-or-mount> [--project]`");
    }
    const res = unlinkRepo(target, { cwd, projectLocal: Boolean(flags.project) });
    const { c, g } = ui;
    const statusText = res.removed ? c.green("removed") : c.dim("not found");
    console.log(`${res.removed ? c.green(g.ok) : c.dim(g.fork)} ${c.bold(res.key)}  ${statusText} ${c.dim(`(${res.scope})`)}`);
    return;
  }

  if (cmd === "links") {
    const { cwd } = resolveCommandRoot(flags);
    const res = listLinks({ cwd });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const { c, g, formatTree } = ui;
    console.log(`${c.bold("Machine links")} ${c.dim(`(${res.configPath})`)}`);
    if (res.machine.length === 0) {
      console.log(`  ${c.dim("(none)")}`);
    } else {
      const rows = res.machine.map((l) => ({
        icon: l.exists ? c.green(g.ok) : c.red(g.fail),
        label: c.bold(l.repo),
        detail: `${g.arrowR} ${l.path}${l.exists ? "" : " [MISSING]"}`,
      }));
      for (const line of formatTree(rows)) console.log(line);
    }
    if (res.projectLocal.length > 0) {
      console.log(`${c.bold("Project-local links")} ${c.dim("(.graft.local.json)")}`);
      const rows = res.projectLocal.map((l) => ({
        icon: l.exists ? c.green(g.ok) : c.red(g.fail),
        label: c.bold(l.mount),
        detail: `${g.arrowR} ${l.path}${l.exists ? "" : " [MISSING]"}`,
      }));
      for (const line of formatTree(rows)) console.log(line);
    }
    return;
  }

  if (cmd === "pull") {
    const { cwd, hasManifest } = resolveCommandRoot(flags);
    if (!hasManifest) {
      if (flags.json) {
        console.log("[]");
      } else {
        console.log(`${ui.c.dim(ui.g.info)} No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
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
      const { c, g, formatTree } = ui;
      for (const r of results) {
        const conflicted = r.conflicts.length > 0;
        const icon = conflicted ? c.red(g.fail) : c.green(g.ok);
        const total = r.updated.length + r.merged.length + r.removed.length;
        const summary = conflicted
          ? c.red(`${r.conflicts.length} conflict${r.conflicts.length === 1 ? "" : "s"}`)
          : total === 0 && r.keptLocal.length === 0
            ? c.green("up to date")
            : c.green("pulled");
        console.log(
          `${icon} ${c.bold(r.name)}  ${summary} ${c.dim(`@ ${r.commit.slice(0, 7)} (${r.resolvedVia})`)}`,
        );
        const rows: TreeEntry[] = [];
        for (const f of r.updated) rows.push({ icon: c.cyan(g.down), label: f, detail: "updated" });
        for (const f of r.merged) rows.push({ icon: c.green(g.merge), label: f, detail: "3-way merged" });
        for (const f of r.removed) rows.push({ icon: c.red(g.del), label: f, detail: "removed" });
        for (const f of r.keptLocal) rows.push({ icon: c.magenta(g.fork), label: f, detail: "kept local" });
        if (r.exportDiff && (r.exportDiff.added.length > 0 || r.exportDiff.removed.length > 0)) {
          const parts: string[] = [];
          if (r.exportDiff.added.length > 0) parts.push(`+${r.exportDiff.added.slice(0, 6).join(", ")}${r.exportDiff.added.length > 6 ? " ..." : ""}`);
          if (r.exportDiff.removed.length > 0) parts.push(`-${r.exportDiff.removed.slice(0, 6).join(", ")}${r.exportDiff.removed.length > 6 ? " ..." : ""}`);
          rows.push({ icon: c.cyan(g.info), label: `exports: ${parts.join(" | ")}` });
        }
        for (const dep of r.peerDependencies ?? []) {
          if (dep.status === "missing") {
            rows.push({
              icon: c.yellow(g.warn),
              label: c.yellow(`missing peerDependency: ${dep.name}@${dep.required}`),
              detail: dep.packageJson ?? undefined,
            });
          } else if (dep.status === "incompatible") {
            rows.push({
              icon: c.yellow(g.warn),
              label: c.yellow(`incompatible peerDependency: ${dep.name} (${dep.installed} != ${dep.required})`),
              detail: dep.packageJson ?? undefined,
            });
          }
        }
        if (r.sourceManifest?.nativeRebuild) {
          rows.push({ icon: c.yellow(g.warn), label: c.yellow("nativeRebuild: true (new native binary / EAS build may be required)") });
        }
        if (r.sourceNote) rows.push({ icon: c.dim(g.info), label: c.dim(r.sourceNote) });
        for (const line of formatTree(rows, { maxItems: Math.max(rows.length, 1) })) console.log(line);
        for (const cf of r.conflicts) {
          console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(`CONFLICT: ${cf}`)}`);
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
        console.log(`${ui.c.dim(ui.g.info)} No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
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
      const { c, g, formatTree } = ui;
      for (const r of results) {
        const total = r.pushed.length + r.added.length + r.deleted.length;
        if (total === 0) {
          console.log(`${c.green(g.ok)} ${c.bold(r.name)}  ${c.green("in-sync")} ${c.dim("(nothing to push)")}`);
          continue;
        }
        const meta: string[] = [];
        if (r.isolatedWorktree) meta.push("isolated worktree");
        if (r.remotePushed) meta.push("remote pushed");
        else if (r.remoteUpToDate) meta.push("remote up-to-date");
        const target = r.branch ? ` ${c.dim(g.arrowR)} ${c.cyan(r.branch)}` : "";
        const verb = r.dryRun ? c.yellow("dry-run") : c.green("pushed");
        const icon = r.dryRun ? c.yellow(g.fork) : c.green(g.ok);
        const suffix = meta.length ? ` ${c.dim(`(${meta.join(` ${g.dot} `)})`)}` : "";
        console.log(`${icon} ${c.bold(r.name)}  ${verb}${target}${suffix}`);
        const rows: TreeEntry[] = [];
        for (const f of r.pushed) rows.push({ icon: c.cyan(g.up), label: f, detail: "modified" });
        for (const f of r.added) rows.push({ icon: c.green(g.add), label: f, detail: "added" });
        for (const f of r.deleted) rows.push({ icon: c.red(g.del), label: f, detail: "deleted" });
        if (r.prUrl) rows.push({ icon: c.cyan(g.link), label: c.cyan(r.prUrl) });
        for (const line of formatTree(rows, { maxItems: Math.max(rows.length, 1) })) console.log(line);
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
        console.log(`${ui.c.dim(ui.g.info)} No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
      }
      return;
    }
    const name = positional[1] ?? null;
    const wantRemote = Boolean(flags.remote);
    const report = reconcileMounts(cwd, name, {
      mode: (typeof flags.mode === "string" ? flags.mode : "both") as ReconcileMode,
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
      groupByRepo: !flags["no-group-by-repo"],
    });
    if (typeof flags["pr-body"] === "string" && report.prBody) {
      const outPath = path.resolve(invokeCwd, flags["pr-body"]);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, report.prBody, "utf8");
    }
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const { c, g, formatTree } = ui;
      for (const m of report.mounts) {
        const isErr = m.action === "error" || m.action === "conflict";
        const isWarn = m.action === "skipped" || Boolean(m.reason && m.reason.includes("aborted"));
        const icon = isErr ? c.red(g.fail) : isWarn ? c.yellow(g.warn) : c.green(g.ok);
        const actionStyled = isErr ? c.red(m.action) : isWarn ? c.yellow(m.action) : c.green(m.action);
        const meta: string[] = [];
        if (m.push?.branch) meta.push(`branch: ${m.push.branch}`);
        if (m.push?.remotePushed) meta.push("remote pushed");
        else if (m.push?.remoteUpToDate) meta.push("remote up-to-date");
        const metaStr = meta.length ? ` ${c.dim(`(${meta.join(` ${g.dot} `)})`)}` : "";
        console.log(
          `${icon} ${c.bold(m.name)}  ${c.dim(m.initialState)} ${c.dim(g.arrowR)} ${actionStyled}${metaStr}`,
        );
        const rows: TreeEntry[] = [];
        if (m.pull) {
          for (const f of m.pull.updated) rows.push({ icon: c.cyan(g.down), label: f, detail: "updated" });
          for (const f of m.pull.merged) rows.push({ icon: c.green(g.merge), label: f, detail: "3-way merged" });
          for (const f of m.pull.removed) rows.push({ icon: c.red(g.del), label: f, detail: "removed" });
        }
        if (m.push?.prUrl) rows.push({ icon: c.cyan(g.link), label: c.cyan(m.push.prUrl) });
        for (const dep of m.peerDependencies ?? []) {
          if (dep.status !== "ok") {
            rows.push({
              icon: c.yellow(g.warn),
              label: c.yellow(
                dep.status === "missing"
                  ? `missing peerDependency: ${dep.name}@${dep.required}`
                  : `incompatible peerDependency: ${dep.name} (${dep.installed} != ${dep.required})`,
              ),
              detail: dep.packageJson ?? undefined,
            });
          }
        }
        if (m.nativeRebuild && (m.action === "pulled" || m.action === "merged-and-pushed")) {
          rows.push({ icon: c.yellow(g.warn), label: c.yellow("nativeRebuild: true (new native binary may be required)") });
        }
        if (m.reason) rows.push({ icon: isWarn ? c.yellow(g.warn) : c.dim(g.info), label: isWarn ? c.yellow(m.reason) : c.dim(m.reason) });
        for (const line of formatTree(rows, { maxItems: Math.max(rows.length, 1) })) console.log(line);
        for (const cf of m.conflicts) console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(`CONFLICT: ${cf}`)}`);
        if (m.error) console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(`ERROR: ${m.error}`)}`);
      }
      if (report.verification) {
        const v = report.verification;
        const vIcon = v.ok ? c.green(g.ok) : c.red(g.fail);
        const vState = v.ok ? c.green("PASSED") : c.red(`FAILED (exit ${v.exitCode})`);
        console.log(`${vIcon} ${c.bold("verify")}  ${vState} ${c.dim(`(${v.command})`)}`);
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
        console.log(`${ui.c.dim(ui.g.info)} No graft.json found in ${cwd}. Run \`graft add\` to register a mount.`);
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
      const { c, g, formatTree, stateBadge } = ui;
      for (const r of report) {
        const displayState = r.state === "in-sync" && !r.sourceAvailable ? "local-clean" : r.state;
        const badge = stateBadge(displayState);
        const refMeta = `${r.to} ${g.arrowL} ${r.repo}:${r.from}@${(r.lockedCommit || "none").slice(0, 7)} (${r.resolvedVia || "offline"})`;
        console.log(`${badge.icon} ${c.bold(r.name)}  ${badge.text}  ${c.dim(refMeta)}`);
        const rows: TreeEntry[] = [];
        for (const f of r.localConflicted) rows.push({ icon: c.red(g.fail), label: c.red(f), detail: "conflicted" });
        for (const f of r.localModified) rows.push({ icon: c.yellow(g.mod), label: f, detail: "modified locally" });
        for (const f of r.localAdded) rows.push({ icon: c.green(g.add), label: f, detail: "added locally" });
        for (const f of r.localMissing) rows.push({ icon: c.red(g.del), label: f, detail: "missing locally" });
        for (const f of r.localForked ?? []) rows.push({ icon: c.magenta(g.fork), label: f, detail: "forked locally" });
        for (const f of r.upstreamChanged) rows.push({ icon: c.cyan(g.down), label: f, detail: "changed upstream" });
        for (const f of r.upstreamAdded) rows.push({ icon: c.cyan(g.add), label: f, detail: "added upstream" });
        for (const f of r.upstreamDeleted) rows.push({ icon: c.red(g.del), label: f, detail: "deleted upstream" });
        for (const dep of r.peerDependencies ?? []) {
          if (dep.status !== "ok") {
            rows.push({
              icon: c.yellow(g.warn),
              label: c.yellow(
                dep.status === "missing"
                  ? `missing peerDependency: ${dep.name}@${dep.required}`
                  : `incompatible peerDependency: ${dep.name} (${dep.installed} != ${dep.required})`,
              ),
              detail: dep.packageJson ?? undefined,
            });
          }
        }
        if (r.sourceNote) rows.push({ icon: c.dim(g.info), label: c.dim(r.sourceNote) });
        if (r.sourceError) {
          const isHardError = r.state === "source-error" || r.state === "broken";
          rows.push({
            icon: isHardError ? c.red(g.fail) : c.dim(g.info),
            label: isHardError ? c.red(r.sourceError) : c.dim(r.sourceError),
          });
        }
        for (const line of formatTree(rows, { maxItems: Math.max(rows.length, 1) })) console.log(line);
      }
    }
    if (cmd === "check" && report.some((r) => r.state !== "in-sync")) {
      process.exit(1);
    }
    return;
  }

  if (cmd === "cache") {
    const sub = positional[1] || "info";
    if (sub !== "info" && sub !== "clean" && sub !== "prune") {
      throw new Error(`Unknown cache subcommand "${sub}". Usage: \`graft cache [info|clean] [repo-or-key] [--json]\``);
    }
    if (sub === "info" && positional[2]) {
      throw new Error(`Unexpected extra argument(s) for \`graft cache info\`: ${positional.slice(2).join(", ")}.`);
    }
    if (sub === "clean" || sub === "prune") {
      const target = positional[2] || null;
      const res = cleanCache({ target });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const { c, g, formatTree } = ui;
      const summary =
        res.removedRepos.length === 0 && res.removedLocks.length === 0
          ? "cache already clean"
          : `freed ${formatBytes(res.freedBytes)} (${res.removedRepos.length} repo${res.removedRepos.length === 1 ? "" : "s"}, ${res.removedLocks.length} stale lock${res.removedLocks.length === 1 ? "" : "s"})`;
      console.log(`${c.green(g.ok)} ${c.bold("graft cache clean")}  ${c.dim(summary)}`);
      const rows = [
        ...res.removedRepos.map((r) => ({
          icon: c.red(g.del),
          label: r.url || r.key,
          detail: formatBytes(r.bytes),
        })),
        ...res.removedLocks.map((name) => ({
          icon: c.yellow(g.del),
          label: name,
          detail: "stale lock",
        })),
      ];
      for (const line of formatTree(rows)) console.log(line);
      if (res.skippedActiveLocks > 0) {
        console.warn(
          `  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.yellow(`Skipped ${res.skippedActiveLocks} actively locked repo(s).`)}`,
        );
      }
      return;
    }

    const info = inspectCache();
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    const { c, g, formatTree } = ui;
    console.log(
      `${c.bold("graft cache")} ${c.dim(`(${info.root})`)}  ${c.cyan(formatBytes(info.totalBytes))} ${c.dim(`${g.dot} ${info.repos.length} repo${info.repos.length === 1 ? "" : "s"}`)}`,
    );
    if (info.repos.length === 0) {
      console.log(`  ${c.dim("(empty)")}`);
    } else {
      const rows = info.repos.map((r) => {
        const modeTag = r.bare ? (r.partial ? "bare/blobless" : "bare") : "legacy-checkout";
        return {
          icon: r.bare ? c.green(g.ok) : c.yellow(g.warn),
          label: r.url || r.key,
          detail: `${formatBytes(r.bytes)}  ${modeTag}  (${r.key})`,
        };
      });
      for (const line of formatTree(rows)) console.log(line);
    }
    if (info.staleLocks.length > 0) {
      console.warn(
        `  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.yellow(`${info.staleLocks.length} stale lock(s) found. Run \`graft cache clean\` to prune.`)}`,
      );
    }
    return;
  }

  if (cmd === "init") {
    const sub = positional[1];
    if (sub !== "ci") {
      throw new Error(`Unknown init target "${sub || ""}". Usage: graft init ci [--type reconcile|fanout] [--pin-major] [--verify <cmd>] [--auto-merge] [--force] [--dry-run]`);
    }
    const { cwd } = resolveCommandRoot(flags);
    const rawType = typeof flags.type === "string" ? flags.type.trim().toLowerCase() : "reconcile";
    if (rawType !== "reconcile" && rawType !== "fanout") {
      throw new Error(`Invalid --type "${rawType}". Expected "reconcile" or "fanout".`);
    }
    const res = initCiWorkflow(cwd, {
      type: rawType as InitCiWorkflowType,
      pinMajor: flags["pin-major"] !== false,
      verify: typeof flags.verify === "string" ? flags.verify : undefined,
      installCommand: typeof flags.install === "string" ? flags.install : undefined,
      tokenSecret: typeof flags["token-secret"] === "string" ? flags["token-secret"] : undefined,
      sshKeySecret: typeof flags["ssh-key-secret"] === "string" ? flags["ssh-key-secret"] : undefined,
      mount: typeof flags.mount === "string" ? flags.mount : undefined,
      branch: typeof flags.branch === "string" ? flags.branch : undefined,
      autoMerge: Boolean(flags["auto-merge"]),
      autoMergeUpstream: Boolean(flags["auto-merge-upstream"]),
      force: Boolean(flags.force),
      dryRun: Boolean(flags["dry-run"]),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(res.content);
    } else {
      const { c, g } = ui;
      console.log(`${c.green(g.ok)} Generated ${c.bold(res.path)} ${c.dim(`(${res.actionRef} ${g.dot} pm=${res.detectedPackageManager})`)}`);
      if (res.detectedVerify) {
        console.log(`  ${c.dim(`verify: ${res.detectedVerify}`)}`);
      }
    }
    return;
  }

  if (cmd === "doctor") {
    if (typeof flags.scan === "string") {
      const maxDepth =
        typeof flags["max-depth"] === "string" && Number.isFinite(Number(flags["max-depth"]))
          ? Math.max(0, Math.floor(Number(flags["max-depth"])))
          : 2;
      const fleet = scanFleetDoctor(path.resolve(invokeCwd, flags.scan), {
        maxDepth,
        fetchRemote: Boolean(flags.fetch),
        github: Boolean(flags.github),
      });
      if (flags.json) {
        console.log(JSON.stringify(fleet, null, 2));
      } else {
        const { c, g, formatTree } = ui;
        console.log(
          `${c.bold("graft doctor --scan")} ${c.dim(`v${VERSION} (${fleet.root})`)}`,
        );
        console.log(
          c.dim(
            `Repos: ${fleet.totals.healthyRepos}/${fleet.totals.repos} healthy  ${g.dot}  Mounts: ${fleet.totals.mounts}  ${g.dot}  Workflow findings: ${fleet.totals.workflowFindings}  ${g.dot}  Warnings: ${fleet.totals.warnings}  ${g.dot}  Errors: ${fleet.totals.errors}`,
          ),
        );
        const rows = fleet.repos.map((r) => {
          const rel = path.relative(fleet.root, r.dir) || ".";
          const stateStr = Object.entries(r.states)
            .map(([k, v]) => `${v} ${k}`)
            .join(", ");
          const wfStr = r.workflowFindingCount > 0 ? `  [ci: ${r.workflowFindingCount}]` : "";
          return {
            icon: r.ok ? (r.workflowFindingCount > 0 ? c.yellow(g.warn) : c.green(g.ok)) : c.red(g.fail),
            label: `${c.bold(rel)}  ${c.dim(`(${r.mountCount} mount${r.mountCount === 1 ? "" : "s"})`)}`,
            detail: `${stateStr || "no mounts"}${wfStr}`,
          };
        });
        for (const line of formatTree(rows, { maxItems: Math.max(rows.length, 1) })) console.log(line);
      }
      if (!fleet.ok) process.exit(1);
      return;
    }

    const { cwd } = resolveCommandRoot(flags);
    const wantGithub = Boolean(flags.github);
    if (flags.fix) {
      const preReport = wantGithub ? doctorMounts(cwd, { fetchRemote: Boolean(flags.fetch), github: false }) : null;
      const fixReport = fixDoctorIssues(cwd, {
        github: wantGithub,
        pinMajor: Boolean(flags["pin-major"]),
        dryRun: Boolean(flags["dry-run"]),
        mountsForGitHub: preReport?.mounts ?? [],
      });
      if (flags.json) {
        console.log(JSON.stringify(fixReport, null, 2));
      } else {
        const { c, g } = ui;
        const prefix = fixReport.dryRun ? "graft doctor --fix --dry-run" : "graft doctor --fix";
        console.log(`${c.bold(prefix)} ${c.dim(`v${VERSION}`)}`);
        if (fixReport.actions.length === 0) {
          console.log(`${c.green(g.ok)} ${c.green("Nothing to fix.")}`);
        } else {
          for (const a of fixReport.actions) {
            const tag = a.applied ? c.green(g.ok) : c.cyan(g.info);
            console.log(`  ${tag} ${a.description}`);
          }
        }
        for (const w of fixReport.warnings) {
          console.warn(`  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.yellow(w)}`);
        }
        for (const e of fixReport.errors) {
          console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(e)}`);
        }
      }
      if (!fixReport.ok) process.exit(1);
      return;
    }

    const report = doctorMounts(cwd, { fetchRemote: Boolean(flags.fetch), github: wantGithub });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const { c, g, formatTree, stateBadge } = ui;
      const envMeta = `${report.environment.platform}/${report.environment.arch} ${g.dot} Node ${report.environment.node} ${g.dot} ${report.environment.git || "git MISSING"}`;
      console.log(`${c.bold("graft doctor")} ${c.dim(`v${VERSION} (${envMeta})`)}`);
      const cachePart = report.cache
        ? `  ${g.dot}  Cache: ${report.cache.repoCount} repo${report.cache.repoCount === 1 ? "" : "s"} (${formatBytes(report.cache.totalBytes)})`
        : "";
      const wfPart =
        report.workflows && report.workflows.graftWorkflowFiles.length > 0
          ? `  ${g.dot}  Workflows: ${report.workflows.graftWorkflowFiles.length} (${report.workflows.findings.length} finding${report.workflows.findings.length === 1 ? "" : "s"})`
          : "";
      console.log(
        c.dim(
          `Mounts: ${report.mounts.length}  ${g.dot}  Machine links: ${report.links.machine.length}  ${g.dot}  Project links: ${report.links.projectLocal.length}${cachePart}${wfPart}`,
        ),
      );
      const rows = report.mounts.map((m) => {
        const displayState = m.state === "in-sync" && !m.sourceAvailable ? "local-clean" : m.state;
        const badge = stateBadge(displayState);
        return {
          icon: badge.icon,
          label: `${c.bold(m.name)}  ${badge.text}`,
          detail: `via ${m.resolvedVia || "offline"}, ref=${m.ref}`,
        };
      });
      for (const line of formatTree(rows)) console.log(line);
      for (const w of report.warnings) {
        console.warn(`  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.yellow(w)}`);
      }
      for (const e of report.errors) {
        console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.red(e)}`);
      }
      if (report.ok && report.warnings.length === 0) {
        console.log(`${c.green(g.ok)} ${c.green("All checks passed.")}`);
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
    const { c, g } = ui;
    const handle = watchMounts(cwd, {
      mountName: name,
      force: Boolean(flags.force),
      updateManifest: Boolean(flags["update-manifest"]),
      pollIntervalMs,
      localOverride,
      onEvent(ev) {
        if (ev.type === "watching") {
          console.log(
            `${c.cyan(g.watch)} ${c.bold(ev.mount)}  watching ${c.dim(`(${ev.mode} ${g.dot} ${ev.resolvedVia})`)} ${c.dim(`${ev.srcRoot} ${g.arrowR} ${ev.dstRoot}`)}`,
          );
        } else if (ev.type === "synced") {
          console.log(`  ${c.green(g.ok)} ${c.dim(`[${ev.mount}]`)} ${ev.file} ${c.dim("synced")}`);
        } else if (ev.type === "removed") {
          console.log(`  ${c.red(g.del)} ${c.dim(`[${ev.mount}]`)} ${ev.file} ${c.dim("removed")}`);
        } else if (ev.type === "skipped-dirty") {
          console.warn(
            `  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.dim(`[${ev.mount}]`)} ${ev.file} ${uiErr.c.yellow("skipped (local edits; run graft push or --force)")}`,
          );
        } else if (ev.type === "source-missing") {
          console.warn(
            `  ${uiErr.c.yellow(uiErr.g.warn)} ${uiErr.c.dim(`[${ev.mount}]`)} paused ${uiErr.c.dim(`(source missing: ${ev.srcRoot})`)}`,
          );
        } else if (ev.type === "source-restored") {
          console.log(`  ${c.green(g.ok)} ${c.dim(`[${ev.mount}]`)} resumed ${c.dim(`(${ev.srcRoot})`)}`);
        } else if (ev.type === "manifest-deferred") {
          console.log(
            `  ${c.dim(g.info)} ${c.dim(`[${ev.mount}]`)} ${c.dim("upstream has uncommitted Git edits; graft.json will update once committed")}`,
          );
        } else if (ev.type === "error") {
          const msg = ev.error instanceof Error ? ev.error.message : String(ev.error);
          console.error(`  ${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.dim(`[${ev.mount}]`)} ${ev.file}: ${uiErr.c.red(msg)}`);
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

  console.error(`${uiErr.c.red(uiErr.g.fail)} Unknown command: ${cmd}. Run \`graft --help\` to see available commands.`);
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
    console.error(`${uiErr.c.red(uiErr.g.fail)} ${uiErr.c.bold(uiErr.c.red("graft error:"))} ${message}`);
  }
  process.exit(1);
}
