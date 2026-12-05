import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./files.mjs";
import { readManifest } from "./manifest.mjs";

export const LOCAL_LINKS_FILENAME = ".graft.local.json";

export function getConfigRoot() {
  return process.env.GRAFT_CONFIG_DIR || path.join(os.homedir(), ".config", "graft");
}

export function getGlobalLinksPath() {
  return path.join(getConfigRoot(), "links.json");
}

/**
 * Normalizes GitHub/GitLab/Bitbucket URLs and shorthand slugs into a stable canonical key
 * so `graft link` matches regardless of whether a user prefers HTTPS or SSH.
 */
export function normalizeRepoKey(repoSpec) {
  if (!repoSpec || typeof repoSpec !== "string") return "";
  let s = repoSpec.trim();
  if (s.startsWith("github:")) s = s.slice("github:".length);
  const ghHttps = s.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (ghHttps) return ghHttps[1];
  const ghSsh = s.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (ghSsh) return ghSsh[1];
  const glHttps = s.match(/^https?:\/\/gitlab\.com\/(.+?)(?:\.git)?\/?$/i);
  if (glHttps) return `gitlab:${glHttps[1]}`;
  const glSsh = s.match(/^git@gitlab\.com:(.+?)(?:\.git)?$/i);
  if (glSsh) return `gitlab:${glSsh[1]}`;
  const bbHttps = s.match(/^https?:\/\/bitbucket\.org\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (bbHttps) return `bitbucket:${bbHttps[1]}`;
  const bbSsh = s.match(/^git@bitbucket\.org:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (bbSsh) return `bitbucket:${bbSsh[1]}`;
  return s.replace(/\.git$/i, "").replace(/\/+$/, "");
}

export function readGlobalLinks() {
  const fp = getGlobalLinksPath();
  if (!fs.existsSync(fp)) return { version: 1, repos: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return { version: 1, repos: parsed?.repos && typeof parsed.repos === "object" ? parsed.repos : {} };
  } catch {
    return { version: 1, repos: {} };
  }
}

export function writeGlobalLinks(data) {
  const sorted = {};
  for (const k of Object.keys(data.repos ?? {}).sort()) {
    sorted[k] = data.repos[k];
  }
  writeFileAtomic(getGlobalLinksPath(), `${JSON.stringify({ version: 1, repos: sorted }, null, 2)}\n`);
}

export function readRepoLocalLinks(cwd) {
  const fp = path.join(cwd, LOCAL_LINKS_FILENAME);
  if (!fs.existsSync(fp)) return { version: 1, mounts: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return { version: 1, mounts: parsed?.mounts && typeof parsed.mounts === "object" ? parsed.mounts : {} };
  } catch {
    return { version: 1, mounts: {} };
  }
}

/**
 * Adds `.graft.local.json` to this Git clone's private `.git/info/exclude` file
 * so machine-specific paths never pollute `git status` or tracked `.gitignore`.
 */
export function ensureGitInfoExclude(cwd, entry = LOCAL_LINKS_FILENAME) {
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

export function writeRepoLocalLinks(cwd, data) {
  const fp = path.join(cwd, LOCAL_LINKS_FILENAME);
  const mounts = data.mounts ?? {};
  if (Object.keys(mounts).length === 0) {
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return;
  }
  const sorted = {};
  for (const k of Object.keys(mounts).sort()) {
    sorted[k] = mounts[k];
  }
  writeFileAtomic(fp, `${JSON.stringify({ version: 1, mounts: sorted }, null, 2)}\n`);
  ensureGitInfoExclude(cwd, LOCAL_LINKS_FILENAME);
}

export function setRepoLocalLink(cwd, mountName, localPath) {
  const data = readRepoLocalLinks(cwd);
  data.mounts[mountName] = localPath;
  writeRepoLocalLinks(cwd, data);
}

export function removeRepoLocalLink(cwd, mountName) {
  const data = readRepoLocalLinks(cwd);
  if (mountName in data.mounts) {
    delete data.mounts[mountName];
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
export function linkRepo(repoOrMount, localPath, { cwd = process.cwd(), projectLocal = false } = {}) {
  if (!repoOrMount || !localPath) {
    throw new Error("linkRepo requires <repo-or-mount> and <local-path>.");
  }
  const absLocal = path.resolve(cwd, localPath);
  if (!fs.existsSync(absLocal)) {
    throw new Error(`Local path does not exist: ${absLocal}`);
  }

  if (projectLocal) {
    setRepoLocalLink(cwd, repoOrMount, absLocal);
    return { scope: "project-local", key: repoOrMount, path: absLocal };
  }

  let targetKey = repoOrMount;
  let matchedMount = false;
  try {
    const manifest = readManifest(cwd);
    if (manifest.mounts[repoOrMount]?.repo) {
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

export function unlinkRepo(repoOrMount, { cwd = process.cwd(), projectLocal = false } = {}) {
  if (!repoOrMount) throw new Error("unlinkRepo requires <repo-or-mount>.");
  if (projectLocal) {
    const removed = removeRepoLocalLink(cwd, repoOrMount);
    return { scope: "project-local", key: repoOrMount, removed };
  }

  let targetKey = repoOrMount;
  try {
    const manifest = readManifest(cwd);
    if (manifest.mounts[repoOrMount]?.repo) {
      targetKey = manifest.mounts[repoOrMount].repo;
    }
  } catch {
    // ignore
  }

  const key = normalizeRepoKey(targetKey);
  const data = readGlobalLinks();
  const existed = key in data.repos || repoOrMount in data.repos;
  delete data.repos[key];
  delete data.repos[repoOrMount];
  writeGlobalLinks(data);
  return { scope: "machine", key, removed: existed };
}

export function listLinks({ cwd = process.cwd() } = {}) {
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

function envKeyForMount(mountName) {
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
export function resolveLocalLink(cwd, mountName, mount, { localOverride = null } = {}) {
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
    if (fs.existsSync(candidate)) {
      return { dir: candidate, via: `env:${envName}` };
    }
  }

  const localLinks = readRepoLocalLinks(cwd);
  const repoLocalVal = localLinks.mounts[mountName];
  if (repoLocalVal) {
    const candidate = path.resolve(cwd, repoLocalVal);
    if (fs.existsSync(candidate)) {
      return { dir: candidate, via: "project-local" };
    }
  }

  if (mount?.repo) {
    const globalLinks = readGlobalLinks();
    const norm = normalizeRepoKey(mount.repo);
    const linked = globalLinks.repos[norm] ?? globalLinks.repos[mount.repo];
    if (linked && fs.existsSync(linked)) {
      return { dir: path.resolve(linked), via: "machine-link" };
    }
  }

  if (mount?.local) {
    const candidate = path.resolve(cwd, mount.local);
    if (fs.existsSync(candidate)) {
      return { dir: candidate, via: "manifest" };
    }
  }

  return null;
}
