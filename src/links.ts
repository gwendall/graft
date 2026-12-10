import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FORBIDDEN_OBJECT_KEYS, writeFileAtomic } from "./files.js";
import { readManifest } from "./manifest.js";
import type { DoctorReport, GraftMountConfig, ParsedGitRemoteUrl } from "./types.js";

export const LOCAL_LINKS_FILENAME = ".graft.local.json" as const;

const FORBIDDEN_LINK_KEYS = FORBIDDEN_OBJECT_KEYS;

export interface GlobalLinksFile {
  version: number;
  repos: Record<string, string>;
}

export interface RepoLocalLinksFile {
  version: number;
  mounts: Record<string, string>;
  pushedBranches?: Record<string, Record<string, string>>;
}

function assertValidLinkKey(key: string): void {
  if (typeof key !== "string" || key.trim().length === 0 || FORBIDDEN_LINK_KEYS.has(key)) {
    throw new Error(`Invalid link key "${String(key)}".`);
  }
}

export function getConfigRoot(): string {
  if (process.env.GRAFT_CONFIG_DIR) return process.env.GRAFT_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, "graft");
  return path.join(os.homedir(), ".config", "graft");
}

export function getGlobalLinksPath(): string {
  return path.join(getConfigRoot(), "links.json");
}

const SCP_SSH_RE = /^([a-zA-Z0-9._-]+)@([^:/\s]+):(.+)$/;

/**
 * Parses an HTTP(S), SSH, Git, or SCP-style Git remote URL into normalized components
 * without leaking embedded credentials (`user:token@`). Returns `null` for non-URLs or `file://`.
 */
export function parseGitRemoteUrl(raw: unknown): ParsedGitRemoteUrl | null {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || /^file:\/\//i.test(s)) return null;

  if (/^(?:https?|ssh|git):\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const scheme = u.protocol.replace(/:$/, "").toLowerCase();
      const host = u.hostname.toLowerCase();
      if (!host) return null;
      const defaultPort = scheme === "https" ? "443" : scheme === "http" ? "80" : scheme === "ssh" ? "22" : "9418";
      const port = u.port && u.port !== defaultPort ? u.port : "";
      const repoPath = decodeURIComponent(u.pathname).replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
      if (!repoPath) return null;
      return { scheme, user: u.username || "", host, port, path: repoPath };
    } catch {
      return null;
    }
  }

  const scp = s.match(SCP_SSH_RE);
  if (scp) {
    const [, user, rawHost, rawPath] = scp;
    const host = rawHost.toLowerCase();
    const repoPath = rawPath.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!repoPath) return null;
    return { scheme: "ssh", user, host, port: "", path: repoPath };
  }

  return null;
}

/**
 * Strips embedded HTTP(S) basic-auth credentials (`user:token@`) or SSH passwords from a remote URL
 * so secrets never leak into `graft.json`, `links.json`, or `@graft-source` headers.
 */
export function stripUrlCredentials(raw: unknown): string {
  if (!raw || typeof raw !== "string") return "";
  const s = raw.trim();
  if (/^(?:https?|ssh|git):\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol === "http:" || u.protocol === "https:") {
        u.username = "";
        u.password = "";
      } else {
        u.password = "";
      }
      return u.toString().replace(/\/+$/, "");
    } catch {
      return s;
    }
  }
  return s;
}

/**
 * Normalizes GitHub, GitLab, Bitbucket, Codeberg, SourceHut, Azure DevOps, AWS CodeCommit,
 * and self-hosted Git URLs/shorthands into a stable, credential-free canonical key
 * so `graft link` and `graft cache` match across HTTPS, `ssh://`, and SCP-style SSH.
 */
export function normalizeRepoKey(repoSpec: string): string {
  if (!repoSpec || typeof repoSpec !== "string") return "";
  let s = repoSpec.trim();
  if (!s) return "";

  if (s.startsWith("github:")) return s.slice("github:".length).replace(/\.git$/i, "").replace(/\/+$/, "");
  if (s.startsWith("gitlab:")) return `gitlab:${s.slice("gitlab:".length).replace(/\.git$/i, "").replace(/\/+$/, "")}`;
  if (s.startsWith("bitbucket:")) {
    return `bitbucket:${s.slice("bitbucket:".length).replace(/\.git$/i, "").replace(/\/+$/, "")}`;
  }
  if (s.startsWith("codeberg:")) {
    return `codeberg:${s.slice("codeberg:".length).replace(/\.git$/i, "").replace(/\/+$/, "")}`;
  }
  if (s.startsWith("srht:") || s.startsWith("sourcehut:")) {
    const rest = s.startsWith("srht:") ? s.slice("srht:".length) : s.slice("sourcehut:".length);
    return `srht:${rest.replace(/\.git$/i, "").replace(/\/+$/, "")}`;
  }
  if (s.startsWith("azure:")) {
    return `azure:${s.slice("azure:".length).replace(/\.git$/i, "").replace(/\/+$/, "")}`;
  }

  const parsed = parseGitRemoteUrl(s);
  if (parsed) {
    const { host, port, path: repoPath } = parsed;
    if (!port) {
      if (host === "github.com") return repoPath;
      if (host === "gitlab.com") return `gitlab:${repoPath}`;
      if (host === "bitbucket.org") return `bitbucket:${repoPath}`;
      if (host === "codeberg.org") return `codeberg:${repoPath}`;
      if (host === "git.sr.ht") return `srht:${repoPath}`;
      if (host === "dev.azure.com") {
        const m = repoPath.match(/^([^/]+)\/([^/]+)\/_git\/([^/]+)$/i);
        if (m) return `azure:${m[1]}/${m[2]}/${m[3]}`;
      }
      if (host === "ssh.dev.azure.com") {
        const m = repoPath.match(/^v3\/([^/]+)\/([^/]+)\/([^/]+)$/i);
        if (m) return `azure:${m[1]}/${m[2]}/${m[3]}`;
      }
      if (host.endsWith(".visualstudio.com")) {
        const org = host.slice(0, -".visualstudio.com".length);
        const m = repoPath.match(/^(?:DefaultCollection\/)?([^/]+)\/_git\/([^/]+)$/i);
        if (org && m) return `azure:${org}/${m[1]}/${m[2]}`;
      }
    }
    return `${host}${port ? `:${port}` : ""}/${repoPath}`;
  }

  return s.replace(/\.git$/i, "").replace(/\/+$/, "");
}

export function readGlobalLinks(): GlobalLinksFile {
  const fp = getGlobalLinksPath();
  if (!fs.existsSync(fp)) return { version: 1, repos: Object.create(null) as Record<string, string> };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse ${fp}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const obj = parsed as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !obj.repos || typeof obj.repos !== "object" || Array.isArray(obj.repos)) {
    throw new Error(`Invalid ${fp}: expected { "version": 1, "repos": { ... } }`);
  }
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`Unsupported version "${String(obj.version)}" in ${fp}: expected version 1.`);
  }
  const safeRepos: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries((obj.repos as Record<string, unknown>) ?? {})) {
    assertValidLinkKey(k);
    if (typeof v !== "string" || v.trim().length === 0) {
      throw new Error(`Invalid path value for "${k}" in ${fp}: expected a non-empty string.`);
    }
    safeRepos[k] = v;
  }
  return { version: 1, repos: safeRepos };
}

export function writeGlobalLinks(data: GlobalLinksFile): void {
  const sorted: Record<string, string> = Object.create(null);
  for (const k of Object.keys(data.repos ?? {}).sort()) {
    assertValidLinkKey(k);
    sorted[k] = data.repos[k];
  }
  writeFileAtomic(getGlobalLinksPath(), `${JSON.stringify({ version: 1, repos: sorted }, null, 2)}\n`);
}

export function readRepoLocalLinks(cwd: string): RepoLocalLinksFile {
  const fp = path.join(cwd, LOCAL_LINKS_FILENAME);
  if (!fs.existsSync(fp)) {
    return {
      version: 1,
      mounts: Object.create(null) as Record<string, string>,
      pushedBranches: Object.create(null) as Record<string, Record<string, string>>,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse ${fp}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const obj = parsed as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || !obj.mounts || typeof obj.mounts !== "object" || Array.isArray(obj.mounts)) {
    throw new Error(`Invalid ${fp}: expected { "version": 1, "mounts": { ... } }`);
  }
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`Unsupported version "${String(obj.version)}" in ${fp}: expected version 1.`);
  }
  const safeMounts: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(obj.mounts as Record<string, unknown>)) {
    assertValidLinkKey(k);
    if (typeof v !== "string" || v.trim().length === 0) {
      throw new Error(`Invalid path value for "${k}" in ${fp}: expected a non-empty string.`);
    }
    safeMounts[k] = v;
  }
  const safePushed: Record<string, Record<string, string>> = Object.create(null);
  if (obj.pushedBranches && typeof obj.pushedBranches === "object" && !Array.isArray(obj.pushedBranches)) {
    for (const [mName, branches] of Object.entries(obj.pushedBranches as Record<string, unknown>)) {
      if (FORBIDDEN_LINK_KEYS.has(mName) || !branches || typeof branches !== "object" || Array.isArray(branches)) continue;
      const bMap: Record<string, string> = Object.create(null);
      for (const [bName, sha] of Object.entries(branches as Record<string, unknown>)) {
        if (!FORBIDDEN_LINK_KEYS.has(bName) && typeof sha === "string") bMap[bName] = sha;
      }
      safePushed[mName] = bMap;
    }
  }
  return { version: 1, mounts: safeMounts, pushedBranches: safePushed };
}

/**
 * Adds `.graft.local.json` to this Git clone's private `.git/info/exclude` file
 * so machine-specific paths never pollute `git status` or tracked `.gitignore`.
 */
export function ensureGitInfoExclude(cwd: string, entry: string = LOCAL_LINKS_FILENAME): boolean {
  try {
    const excludeRel = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!excludeRel) return false;
    const excludePath = path.resolve(cwd, excludeRel);
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(entry)) return true;
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}${entry}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function writeRepoLocalLinks(cwd: string, data: RepoLocalLinksFile): void {
  const fp = path.join(cwd, LOCAL_LINKS_FILENAME);
  const mounts = data.mounts ?? {};
  const pushedBranches = data.pushedBranches ?? {};
  const hasPushed = Object.keys(pushedBranches).some((k) => Object.keys(pushedBranches[k] ?? {}).length > 0);
  if (Object.keys(mounts).length === 0 && !hasPushed) {
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return;
  }
  const sorted: Record<string, string> = Object.create(null);
  for (const k of Object.keys(mounts).sort()) {
    assertValidLinkKey(k);
    sorted[k] = mounts[k];
  }
  const payload: RepoLocalLinksFile = { version: 1, mounts: sorted };
  if (hasPushed) {
    const sortedPushed: Record<string, Record<string, string>> = Object.create(null);
    for (const mName of Object.keys(pushedBranches).sort()) {
      const bObj = pushedBranches[mName];
      if (!bObj || Object.keys(bObj).length === 0) continue;
      const sb: Record<string, string> = Object.create(null);
      for (const bName of Object.keys(bObj).sort()) sb[bName] = bObj[bName];
      sortedPushed[mName] = sb;
    }
    payload.pushedBranches = sortedPushed;
  }
  writeFileAtomic(fp, `${JSON.stringify(payload, null, 2)}\n`);
  ensureGitInfoExclude(cwd, LOCAL_LINKS_FILENAME);
}

export function getLastPushedBranchCommit(cwd: string, mountName: string, branch: string): string | null {
  try {
    const data = readRepoLocalLinks(cwd);
    const bMap = data.pushedBranches?.[mountName];
    return bMap && Object.hasOwn(bMap, branch) ? bMap[branch] : null;
  } catch {
    return null;
  }
}

export function recordPushedBranchCommit(cwd: string, mountName: string, branch: string, commitSha: string): void {
  if (!mountName || !branch || !commitSha || FORBIDDEN_LINK_KEYS.has(mountName) || FORBIDDEN_LINK_KEYS.has(branch)) {
    return;
  }
  const data = readRepoLocalLinks(cwd);
  const pushed = data.pushedBranches ?? Object.create(null);
  data.pushedBranches = pushed;
  if (!pushed[mountName]) pushed[mountName] = Object.create(null);
  pushed[mountName][branch] = commitSha;
  writeRepoLocalLinks(cwd, data);
}

export function setRepoLocalLink(cwd: string, mountName: string, localPath: string): void {
  assertValidLinkKey(mountName);
  const data = readRepoLocalLinks(cwd);
  data.mounts[mountName] = localPath;
  writeRepoLocalLinks(cwd, data);
}

export function removeRepoLocalLink(cwd: string, mountName: string): boolean {
  const data = readRepoLocalLinks(cwd);
  let changed = false;
  if (Object.hasOwn(data.mounts, mountName)) {
    delete data.mounts[mountName];
    changed = true;
  }
  if (data.pushedBranches && Object.hasOwn(data.pushedBranches, mountName)) {
    delete data.pushedBranches[mountName];
    changed = true;
  }
  if (changed) {
    writeRepoLocalLinks(cwd, data);
    return true;
  }
  return false;
}

/**
 * Links a repo slug (or mount name from current `graft.json`) to a local checkout on this machine.
 * Default scope is machine-global (`~/.config/graft/links.json`); pass `projectLocal: true`
 * to store a per-repo override in `.graft.local.json` (excluded via `.git/info/exclude`).
 */
export function linkRepo(
  repoOrMount: string,
  localPath: string,
  { cwd = process.cwd(), projectLocal = false }: { cwd?: string; projectLocal?: boolean } = {},
): { scope: "machine" | "project-local"; key: string; path: string; warning?: string | null } {
  if (!repoOrMount || !localPath) {
    throw new Error("linkRepo requires <repo-or-mount> and <local-path>.");
  }
  const absLocal = path.resolve(cwd, localPath);
  if (!fs.existsSync(absLocal)) {
    throw new Error(`Local path does not exist: ${absLocal}`);
  }

  if (projectLocal) {
    assertValidLinkKey(repoOrMount);
    const key = repoOrMount.includes("/") || repoOrMount.includes(":") ? normalizeRepoKey(repoOrMount) : repoOrMount;
    setRepoLocalLink(cwd, key, absLocal);
    return { scope: "project-local", key, path: absLocal };
  }

  assertValidLinkKey(repoOrMount);

  let targetKey = repoOrMount;
  let matchedMount = false;
  try {
    const manifest = readManifest(cwd);
    if (Object.hasOwn(manifest.mounts, repoOrMount) && manifest.mounts[repoOrMount]?.repo) {
      targetKey = manifest.mounts[repoOrMount].repo;
      matchedMount = true;
    }
  } catch {
    // No manifest in cwd; treat repoOrMount directly as repo slug
  }

  const key = normalizeRepoKey(targetKey);
  const looksLikeRepoSlug = key.includes("/") || key.includes(":");
  const warning =
    !matchedMount && !looksLikeRepoSlug
      ? `"${repoOrMount}" was not found in graft.json and does not look like a repo slug (e.g. owner/repo). Link using the repo slug (e.g. \`graft link acme/${repoOrMount} ${localPath}\`) so it matches across repos.`
      : null;
  const data = readGlobalLinks();
  data.repos[key] = absLocal;
  writeGlobalLinks(data);
  return { scope: "machine", key, path: absLocal, warning };
}

export function unlinkRepo(
  repoOrMount: string,
  { cwd = process.cwd(), projectLocal = false }: { cwd?: string; projectLocal?: boolean } = {},
): { scope: "machine" | "project-local"; key: string; removed: boolean } {
  if (!repoOrMount) throw new Error("unlinkRepo requires <repo-or-mount>.");
  assertValidLinkKey(repoOrMount);
  if (projectLocal) {
    const norm = repoOrMount.includes("/") || repoOrMount.includes(":") ? normalizeRepoKey(repoOrMount) : repoOrMount;
    const removedNorm = removeRepoLocalLink(cwd, norm);
    const removedRaw = norm !== repoOrMount ? removeRepoLocalLink(cwd, repoOrMount) : false;
    return { scope: "project-local", key: norm, removed: removedNorm || removedRaw };
  }

  let targetKey = repoOrMount;
  try {
    const manifest = readManifest(cwd);
    if (Object.hasOwn(manifest.mounts, repoOrMount) && manifest.mounts[repoOrMount]?.repo) {
      targetKey = manifest.mounts[repoOrMount].repo;
    }
  } catch {
    // ignore
  }

  const key = normalizeRepoKey(targetKey);
  const data = readGlobalLinks();
  const existed = Object.hasOwn(data.repos, key) || Object.hasOwn(data.repos, repoOrMount);
  delete data.repos[key];
  delete data.repos[repoOrMount];
  writeGlobalLinks(data);
  return { scope: "machine", key, removed: existed };
}

export function listLinks({ cwd = process.cwd() }: { cwd?: string } = {}): DoctorReport["links"] {
  const globalData = readGlobalLinks();
  const localData = readRepoLocalLinks(cwd);
  const machine = Object.entries(globalData.repos).map(([repo, dir]) => ({
    repo,
    path: dir,
    exists: fs.existsSync(dir),
  }));
  const projectLocal = Object.entries(localData.mounts).map(([mount, rawPath]) => {
    const resolved = path.resolve(cwd, rawPath);
    return {
      mount,
      path: resolved,
      raw: rawPath,
      exists: fs.existsSync(resolved),
    };
  });
  return { machine, projectLocal, configPath: getGlobalLinksPath() };
}

function envKeyForMount(mountName: string): string {
  return `GRAFT_LOCAL_${mountName.replace(/[^a-zA-Z0-9]+/g, "_").toUpperCase()}`;
}

/**
 * Resolves a local checkout path for a mount using machine-portable layering:
 * 1. Explicit CLI `--local` override
 * 2. Environment variable `GRAFT_LOCAL_<MOUNT_NAME>`
 * 3. Per-repo gitignored `.graft.local.json`
 * 4. Machine-global `~/.config/graft/links.json` (keyed by canonical repo slug)
 * 5. Optional legacy `mount.local` field in `graft.json`
 */
export function resolveLocalLink(
  cwd: string,
  mountName: string,
  mount: Partial<GraftMountConfig>,
  { localOverride = null }: { localOverride?: string | null } = {},
): { dir: string; via: string } | null {
  if (localOverride) {
    const candidate = path.resolve(cwd, localOverride);
    if (!fs.existsSync(candidate)) {
      throw new Error(`--local path does not exist: ${candidate}`);
    }
    return { dir: candidate, via: "cli" };
  }

  const envName = envKeyForMount(mountName);
  const envVal = process.env[envName];
  if (envVal) {
    const candidate = path.resolve(cwd, envVal);
    if (!fs.existsSync(candidate)) {
      throw new Error(`Environment variable ${envName} points to non-existent path: ${candidate}`);
    }
    return { dir: candidate, via: `env:${envName}` };
  }

  const localLinks = readRepoLocalLinks(cwd);
  const normRepo = mount?.repo ? normalizeRepoKey(mount.repo) : null;
  const repoLocalVal = Object.hasOwn(localLinks.mounts, mountName)
    ? localLinks.mounts[mountName]
    : normRepo && Object.hasOwn(localLinks.mounts, normRepo)
      ? localLinks.mounts[normRepo]
      : mount?.repo && Object.hasOwn(localLinks.mounts, mount.repo)
        ? localLinks.mounts[mount.repo]
        : null;
  if (repoLocalVal) {
    const candidate = path.resolve(cwd, repoLocalVal);
    if (fs.existsSync(candidate)) {
      return { dir: candidate, via: "project-local" };
    }
  }

  if (mount?.repo) {
    const globalLinks = readGlobalLinks();
    const norm = normalizeRepoKey(mount.repo);
    const linked = Object.hasOwn(globalLinks.repos, norm)
      ? globalLinks.repos[norm]
      : Object.hasOwn(globalLinks.repos, mount.repo)
        ? globalLinks.repos[mount.repo]
        : null;
    if (linked && fs.existsSync(linked)) {
      return { dir: path.resolve(linked), via: "machine-link" };
    }
  }

  if (mount?.local) {
    if (process.env.GRAFT_ALLOW_MANIFEST_LOCAL !== "1") {
      throw new Error(
        `Unsafe manifest "local" redirect ("${mount.local}") in graft.json for mount "${mountName}". Committed manifests cannot point to arbitrary local directories; use \`graft link ${mount?.repo || mountName} <path>\` or .graft.local.json (or set GRAFT_ALLOW_MANIFEST_LOCAL=1 if you explicitly trust this manifest).`,
      );
    }
    const candidate = path.resolve(cwd, mount.local);
    if (fs.existsSync(candidate)) {
      return { dir: candidate, via: "manifest" };
    }
  }

  return null;
}
