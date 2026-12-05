import fs from "node:fs";
import path from "node:path";
import { assertSafeSubpath, matchesPatterns, removeEmptyParents, writeFileAtomic } from "./files.mjs";
import { getHeadCommit, resolveSourceRepo } from "./git.mjs";
import { readManifest, writeManifest } from "./manifest.mjs";
import { hashCanonicalBuffer, isBinaryBuffer, stampProvenanceHeader } from "./provenance.mjs";

/**
 * Live local file-copy watcher (zero symlinks -> 100% Expo Metro / Vite / Next compatible).
 * Mirrors upstream edits into the consumer repo in < 50ms while refusing to overwrite
 * locally modified files unless `force` is enabled.
 */
export function watchMounts(cwd, { mountName = null, force = false, onEvent = () => {} } = {}) {
  const manifest = readManifest(cwd);
  const names = mountName ? [mountName] : Object.keys(manifest.mounts);
  if (names.length === 0) {
    throw new Error("No mounts found in graft.json. Run `graft add` first.");
  }

  const watchers = [];
  const timers = new Map();

  for (const name of names) {
    const mount = manifest.mounts[name];
    if (!mount) throw new Error(`Mount "${name}" not found in graft.json.`);
    const { dir: srcRepoDir, isLocalCheckout } = resolveSourceRepo(cwd, mount, { fetchRemote: false });
    if (!isLocalCheckout) {
      throw new Error(`Mount "${name}" needs a "local" checkout path in graft.json to use watch.`);
    }

    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from");
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    if (!fs.existsSync(srcRoot)) {
      throw new Error(`Source directory does not exist: ${srcRoot}`);
    }

    const syncOne = (relRaw) => {
      const rel = relRaw.replace(/\\/g, "/");
      if (!matchesPatterns(rel, mount.include, mount.exclude)) return;

      const srcPath = path.join(srcRoot, rel);
      const dstPath = path.join(dstRoot, rel);
      const currentManifest = readManifest(cwd);
      const m = currentManifest.mounts[name];
      if (!m) return;
      m.files = m.files ?? {};

      if (!fs.existsSync(srcPath)) {
        if (fs.existsSync(dstPath)) {
          const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel);
          if (localHash === m.files[rel] || force) {
            fs.unlinkSync(dstPath);
            removeEmptyParents(path.dirname(dstPath), dstRoot);
            delete m.files[rel];
            writeManifest(cwd, currentManifest);
            onEvent({ type: "removed", mount: name, file: rel });
          } else {
            onEvent({ type: "skipped-dirty", mount: name, file: rel });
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
        if (localHash === upHash) return;
        const lockedHash = m.files[rel];
        if (lockedHash && localHash !== lockedHash && !force) {
          onEvent({ type: "skipped-dirty", mount: name, file: rel });
          return;
        }
      }

      const commit = getHeadCommit(srcRepoDir) || "local";
      const outBuf =
        m.header === false || isBinaryBuffer(upBuf)
          ? upBuf
          : Buffer.from(
              stampProvenanceHeader(upBuf.toString("utf8"), rel, {
                repo: m.repo,
                sourceRelPath: `${m.from.replace(/\/+$/, "")}/${rel}`,
                commit,
              }),
              "utf8",
            );

      writeFileAtomic(dstPath, outBuf, { mode: stat.mode });
      m.commit = commit;
      m.files[rel] = upHash;
      writeManifest(cwd, currentManifest);
      onEvent({ type: "synced", mount: name, file: rel });
    };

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
    onEvent({ type: "watching", mount: name, srcRoot, dstRoot });
  }

  return {
    close() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const w of watchers) w.close();
    },
  };
}
