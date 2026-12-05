import fs from "node:fs";
import path from "node:path";
import {
  assertSafeSubpath,
  matchesPatterns,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.mjs";
import { getHeadCommit, resolveSourceRepo } from "./git.mjs";
import { readManifest, writeManifest } from "./manifest.mjs";
import { hashCanonicalBuffer, isBinaryBuffer, stampProvenanceHeader } from "./provenance.mjs";

/**
 * Live local file-copy watcher (zero symlinks -> 100% Expo Metro / Vite / Next compatible).
 * Mirrors upstream edits into the consumer repo in < 50ms while refusing to overwrite
 * locally modified files unless `force` is enabled.
 *
 * - Keeps `graft.json` clean during rapid dev edits (tracks synced hashes in memory unless `updateManifest: true`).
 * - Supports `pollIntervalMs` fallback (`--poll`) for Docker bind mounts, WSL2, NFS, and Syncthing.
 */
export function watchMounts(
  cwd,
  {
    mountName = null,
    force = false,
    updateManifest = false,
    pollIntervalMs = 0,
    localOverride = null,
    onEvent = () => {},
  } = {},
) {
  const manifest = readManifest(cwd);
  const names = mountName ? [mountName] : Object.keys(manifest.mounts);
  if (names.length === 0) {
    throw new Error("No mounts found in graft.json. Run `graft add` first.");
  }

  const watchers = [];
  const intervals = [];
  const timers = new Map();

  for (const name of names) {
    const mount = manifest.mounts[name];
    if (!mount) throw new Error(`Mount "${name}" not found in graft.json.`);
    const { dir: srcRepoDir, isLocalCheckout, resolvedVia } = resolveSourceRepo(cwd, mount, {
      mountName: name,
      fetchRemote: false,
      localOverride,
    });
    if (!isLocalCheckout) {
      throw new Error(
        `Mount "${name}" has no local checkout linked on this machine. Run \`graft link ${name} <local-path>\` (or pass --local <path>) to use watch.`,
      );
    }

    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    if (!fs.existsSync(srcRoot)) {
      throw new Error(`Source directory does not exist: ${srcRoot}`);
    }

    // Track last-synced hashes in memory so we protect dirty local edits without churning graft.json on every save
    const knownHashes = new Map(Object.entries(mount.files ?? {}));
    // Deduplicate repeated skipped-dirty events (especially under --poll)
    const lastSkippedKey = new Map();

    const persistManifestIfRequested = (rel, upHash, commit, removed = false) => {
      if (!updateManifest) return;
      const currentManifest = readManifest(cwd);
      const m = currentManifest.mounts[name];
      if (!m) return;
      m.files = m.files ?? {};
      if (removed) {
        delete m.files[rel];
      } else {
        m.commit = commit;
        m.files[rel] = upHash;
      }
      writeManifest(cwd, currentManifest);
    };

    const syncOne = (relRaw) => {
      const rel = relRaw.replace(/\\/g, "/");
      if (!matchesPatterns(rel, mount.include, mount.exclude)) return;

      const srcPath = path.join(srcRoot, rel);
      const dstPath = path.join(dstRoot, rel);

      if (!fs.existsSync(srcPath)) {
        if (fs.existsSync(dstPath)) {
          const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel);
          const expectedHash = knownHashes.get(rel);
          if (localHash === expectedHash || force) {
            fs.unlinkSync(dstPath);
            removeEmptyParents(path.dirname(dstPath), dstRoot);
            knownHashes.delete(rel);
            persistManifestIfRequested(rel, null, null, true);
            onEvent({ type: "removed", mount: name, file: rel });
          } else {
            const skipKey = `deleted:${localHash}`;
            if (lastSkippedKey.get(rel) !== skipKey) {
              lastSkippedKey.set(rel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: rel });
            }
          }
        }
        return;
      }

      let stat;
      try {
        stat = fs.lstatSync(srcPath);
      } catch {
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return;

      let upBuf;
      try {
        upBuf = fs.readFileSync(srcPath);
      } catch {
        return;
      }
      const upHash = hashCanonicalBuffer(upBuf, rel);

      if (fs.existsSync(dstPath)) {
        const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel);
        if (localHash === upHash) {
          knownHashes.set(rel, upHash);
          return;
        }
        const expectedHash = knownHashes.get(rel);
        if (expectedHash && localHash !== expectedHash && !force) {
          const skipKey = `${upHash}:${localHash}`;
          if (lastSkippedKey.get(rel) !== skipKey) {
            lastSkippedKey.set(rel, skipKey);
            onEvent({ type: "skipped-dirty", mount: name, file: rel });
          }
          return;
        }
      }

      lastSkippedKey.delete(rel);
      const commit = getHeadCommit(srcRepoDir) || "local";
      const cleanFrom = mount.from.replace(/\/+$/, "");
      const sourceRelPath = !cleanFrom || cleanFrom === "." ? rel : `${cleanFrom}/${rel}`;
      const outBuf =
        mount.header === false || isBinaryBuffer(upBuf)
          ? upBuf
          : Buffer.from(
              stampProvenanceHeader(upBuf.toString("utf8"), rel, {
                repo: mount.repo,
                sourceRelPath,
                commit,
              }),
              "utf8",
            );

      writeFileAtomic(dstPath, outBuf, { mode: stat.mode });
      knownHashes.set(rel, upHash);
      persistManifestIfRequested(rel, upHash, commit, false);
      onEvent({ type: "synced", mount: name, file: rel });
    };

    const mode = pollIntervalMs > 0 ? "poll" : "fs";
    if (pollIntervalMs > 0) {
      let lastSeenFiles = new Set(walkFilteredFiles(srcRoot, mount));
      const iv = setInterval(() => {
        try {
          const currentFiles = walkFilteredFiles(srcRoot, mount);
          const currentSet = new Set(currentFiles);
          for (const rel of currentFiles) {
            syncOne(rel);
          }
          for (const oldRel of lastSeenFiles) {
            if (!currentSet.has(oldRel)) syncOne(oldRel);
          }
          lastSeenFiles = currentSet;
        } catch (err) {
          onEvent({ type: "error", mount: name, file: "*", error: err });
        }
      }, pollIntervalMs);
      intervals.push(iv);
    } else {
      const watcher = fs.watch(srcRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const key = `${name}:${filename}`;
        if (timers.has(key)) clearTimeout(timers.get(key));
        timers.set(
          key,
          setTimeout(() => {
            timers.delete(key);
            try {
              syncOne(String(filename));
            } catch (err) {
              onEvent({ type: "error", mount: name, file: String(filename), error: err });
            }
          }, 50),
        );
      });
      watchers.push(watcher);
    }

    onEvent({ type: "watching", mount: name, srcRoot, dstRoot, mode, resolvedVia });
  }

  return {
    close() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const iv of intervals) clearInterval(iv);
      intervals.length = 0;
      for (const w of watchers) w.close();
      watchers.length = 0;
    },
  };
}
