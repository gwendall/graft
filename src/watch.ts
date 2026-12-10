import fs from "node:fs";
import path from "node:path";
import {
  assertNoSymlinkSegments,
  assertSafeSubpath,
  exactPathExists,
  findBlockingFileAncestor,
  findCaseInsensitiveMatch,
  findDirCaseBlocker,
  findMismatchedAncestorDir,
  isForkedFile,
  joinSourceRelPath,
  matchesPatterns,
  removeEmptyParents,
  walkFilteredFiles,
  writeFileAtomic,
} from "./files.js";
import { findIgnoredRepoPaths, getCurrentBranch, getHeadCommit, getRepoDirtyFiles, isBareGitRepo, isGitRepo, resolveRefCommit, resolveSourceRepo, withRepoLock } from "./git.js";
import { readManifest, writeManifest } from "./manifest.js";
import { hashCanonicalBuffer, isBinaryBuffer, stampProvenanceHeader } from "./provenance.js";
import type { WatchOptions } from "./types.js";

/**
 * Live local file-copy watcher (zero symlinks -> 100% Expo Metro / Vite / Next compatible).
 * Mirrors upstream edits, file <-> dir swaps, and case-only renames into the consumer repo
 * in < 50ms while refusing to overwrite locally modified files unless `force` is enabled.
 */
export function watchMounts(
  cwd: string,
  {
    mountName = null,
    force = false,
    updateManifest = false,
    pollIntervalMs = 0,
    localOverride = null,
    onEvent = () => {},
  }: WatchOptions = {},
): { close(): void } {
  const manifest = readManifest(cwd);
  const names = mountName ? [mountName] : Object.keys(manifest.mounts);
  if (names.length === 0) {
    throw new Error("No mounts found in graft.json. Run `graft add` first.");
  }

  const watchers: fs.FSWatcher[] = [];
  const intervals: ReturnType<typeof setInterval>[] = [];
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const closeAll = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    for (const iv of intervals) clearInterval(iv);
    intervals.length = 0;
    for (const w of watchers) w.close();
    watchers.length = 0;
  };

  try {
  for (const name of names) {
    if (!Object.hasOwn(manifest.mounts, name)) {
      throw new Error(`Mount "${name}" not found in graft.json.`);
    }
    const mount = manifest.mounts[name];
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
    if (isBareGitRepo(srcRepoDir)) {
      throw new Error(
        `Mount "${name}" points to bare Git repository at ${srcRepoDir}. \`graft watch\` requires a checked-out working tree.`,
      );
    }

    const srcRoot = assertSafeSubpath(srcRepoDir, mount.from, "mount.from", { allowRoot: true });
    const dstRoot = assertSafeSubpath(cwd, mount.to, "mount.to");
    assertNoSymlinkSegments(srcRepoDir, srcRoot, "mount.from");
    assertNoSymlinkSegments(cwd, dstRoot, "mount.to");
    if (!fs.existsSync(srcRoot)) {
      throw new Error(`Source directory does not exist: ${srcRoot}`);
    }

    const stripHeader = mount.header !== false;
    const knownHashes = new Map<string, string>(Object.entries(mount.files ?? {}));
    const lastSkippedKey = new Map<string, string>();
    const forkedSkippedKey = new Map<string, string>();
    const lastErrorKey = new Map<string, string>();
    let warnedDirtyManifest = false;

    const reportErrorOnce = (fileKey: string, err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      if (lastErrorKey.get(fileKey) === msg) return;
      lastErrorKey.set(fileKey, msg);
      onEvent({ type: "error", mount: name, file: fileKey, error: err });
    };

    const walkUpstreamFiles = (): string[] => {
      const all = walkFilteredFiles(srcRoot, mount);
      if (all.length === 0 || !isGitRepo(srcRepoDir)) return all;
      const ignoredSet = new Set(
        findIgnoredRepoPaths(
          srcRepoDir,
          all.map((rel) => joinSourceRelPath(mount.from, rel)),
        ),
      );
      return ignoredSet.size === 0 ? all : all.filter((rel) => !ignoredSet.has(joinSourceRelPath(mount.from, rel)));
    };

    const persistManifestIfRequested = (
      rel: string,
      upHash: string | null,
      commit: string | null,
      { removed = false, renamedFrom = null }: { removed?: boolean; renamedFrom?: string | null } = {},
    ): void => {
      if (!updateManifest) return;
      let snapshotFiles: Record<string, string> | null = null;
      const forkedDeferred = new Set<string>();
      let resolvedCommit: string | null = commit;
      const upstreamIsGit = isGitRepo(srcRepoDir);
      if (upstreamIsGit) {
        const subPath = mount.from === "." ? undefined : mount.from;
        const targetRef = mount.ref || "main";
        const curBranch = getCurrentBranch(srcRepoDir);
        const headCommit = getHeadCommit(srcRepoDir);
        const refCommit = resolveRefCommit(srcRepoDir, targetRef);
        const onTrackedRef = curBranch === targetRef || (headCommit && refCommit && headCommit === refCommit);
        const isDirty = getRepoDirtyFiles(srcRepoDir, subPath).length > 0;
        // Never write graft.json from uncommitted WIP, wrong upstream branch, or partial snapshot with skipped dirty files!
        if (isDirty || !onTrackedRef || lastSkippedKey.size > 0) {
          if (!warnedDirtyManifest) {
            warnedDirtyManifest = true;
            onEvent({ type: "manifest-deferred", mount: name });
          }
          return;
        }
        if (headCommit) resolvedCommit = headCommit;
      } else if (lastSkippedKey.size > 0) {
        warnedDirtyManifest = true;
        return;
      }

      if (upstreamIsGit || !rel || warnedDirtyManifest) {
        // Verify full mount snapshot matches upstream before writing graft.json (works for BOTH Git and non-Git upstreams!)
        const upFiles = walkUpstreamFiles();
        const snap: Record<string, string> = Object.create(null);
        for (const f of upFiles) {
          const dPath = path.join(dstRoot, f);
          if (!exactPathExists(dstRoot, f)) {
            if (isForkedFile(f, mount)) {
              forkedDeferred.add(f);
              continue;
            }
            return;
          }
          try {
            if (!fs.lstatSync(dPath).isFile()) return;
            const lh = hashCanonicalBuffer(fs.readFileSync(dPath), f, { stripHeader });
            const uh = hashCanonicalBuffer(fs.readFileSync(path.join(srcRoot, f)), f, { stripHeader });
            if (lh !== uh) {
              if (isForkedFile(f, mount)) {
                forkedDeferred.add(f);
                continue;
              }
              return;
            }
            snap[f] = uh;
          } catch {
            return;
          }
        }
        snapshotFiles = snap;
      }
      warnedDirtyManifest = false;
      withRepoLock(cwd, () => {
        const currentManifest = readManifest(cwd);
        const m = currentManifest.mounts[name];
        if (!m) return;
        const prevCommit = m.commit;
        const prevFiles: Record<string, string> = m.files ?? Object.create(null);
        const prevFileCommits: Record<string, string> = m.fileCommits ?? Object.create(null);
        if (snapshotFiles) {
          const nextFileCommits: Record<string, string> = Object.create(null);
          let hasNextFileCommits = false;
          for (const f of forkedDeferred) {
            if (Object.hasOwn(prevFiles, f)) {
              snapshotFiles[f] = prevFiles[f];
              const baseC = prevFileCommits[f] || prevCommit;
              if (baseC && baseC !== (resolvedCommit || prevCommit)) {
                nextFileCommits[f] = baseC;
                hasNextFileCommits = true;
              }
            }
          }
          // Ensure no previously-tracked deleted file is still lingering unsynced in dstRoot
          for (const prev of Object.keys(prevFiles)) {
            if (!(prev in snapshotFiles) && exactPathExists(dstRoot, prev)) {
              if (isForkedFile(prev, mount)) {
                snapshotFiles[prev] = prevFiles[prev];
                const baseC = prevFileCommits[prev] || prevCommit;
                if (baseC && baseC !== (resolvedCommit || prevCommit)) {
                  nextFileCommits[prev] = baseC;
                  hasNextFileCommits = true;
                }
                continue;
              }
              try {
                if (fs.lstatSync(path.join(dstRoot, prev)).isFile()) return;
              } catch {}
            }
          }
          const nextCommit = resolvedCommit || prevCommit;
          const prevKeys = Object.keys(prevFiles);
          const nextKeys = Object.keys(snapshotFiles);
          const sameFiles =
            prevKeys.length === nextKeys.length &&
            nextKeys.every((k) => prevFiles[k] === snapshotFiles[k]);
          const prevFcKeys = Object.keys(prevFileCommits);
          const nextFcKeys = Object.keys(nextFileCommits);
          const sameFc =
            prevFcKeys.length === nextFcKeys.length &&
            nextFcKeys.every((k) => prevFileCommits[k] === nextFileCommits[k]);
          if (prevCommit === nextCommit && sameFiles && sameFc) {
            return;
          }
          if (resolvedCommit) m.commit = resolvedCommit;
          if (hasNextFileCommits) m.fileCommits = nextFileCommits;
          else delete m.fileCommits;
          m.files = snapshotFiles;
        } else {
          m.files = m.files ?? Object.create(null);
          let changed = false;
          if (renamedFrom && renamedFrom in m.files) {
            delete m.files[renamedFrom];
            changed = true;
          }
          if (removed) {
            if (rel in m.files) {
              delete m.files[rel];
              changed = true;
            }
          } else {
            if (resolvedCommit && m.commit !== resolvedCommit) {
              m.commit = resolvedCommit;
              changed = true;
            }
            if (upHash !== null && m.files[rel] !== upHash) {
              m.files[rel] = upHash;
              changed = true;
            }
          }
          if (!changed) return;
        }
        writeManifest(cwd, currentManifest);
      });
    };

    const performCaseRename = (oldRel: string, newRel: string): boolean => {
      // Never rename an untracked consumer-only file unless --force is enabled!
      if (!force && !knownHashes.has(oldRel)) {
        const skipKey = `untracked-case-collision:${oldRel}->${newRel}`;
        if (lastSkippedKey.get(newRel) !== skipKey) {
          lastSkippedKey.set(newRel, skipKey);
          onEvent({ type: "skipped-dirty", mount: name, file: newRel });
        }
        return false;
      }
      const oldDst = assertSafeSubpath(dstRoot, oldRel, "destination file");
      const newDst = assertSafeSubpath(dstRoot, newRel, "destination file");
      assertNoSymlinkSegments(cwd, oldDst, "destination file");
      assertNoSymlinkSegments(cwd, newDst, "destination file");
      // On case-sensitive FS, never overwrite a pre-existing distinct file/dir at `newRel`!
      if (exactPathExists(dstRoot, newRel)) {
        const skipKey = `case-collision:${oldRel}->${newRel}`;
        if (lastSkippedKey.get(newRel) !== skipKey) {
          lastSkippedKey.set(newRel, skipKey);
          onEvent({ type: "skipped-dirty", mount: name, file: newRel });
        }
        return false;
      }
      // Check if an old-cased parent dir still contains other entries on a case-insensitive FS before moving anything
      if (findDirCaseBlocker(dstRoot, oldRel, newRel, new Set([oldRel]))) {
        const skipKey = `case-dir-blocked:${oldRel}->${newRel}`;
        if (lastSkippedKey.get(newRel) !== skipKey) {
          lastSkippedKey.set(newRel, skipKey);
          onEvent({ type: "skipped-dirty", mount: name, file: newRel });
        }
        return false;
      }
      if (exactPathExists(dstRoot, oldRel) && fs.lstatSync(oldDst).isFile()) {
        // Stage tmpDst directly inside dstRoot so old empty parent dirs (e.g. Components/)
        // can be removed BEFORE creating new parent dirs (e.g. components/) on APFS/NTFS.
        const tmpDst = path.join(
          dstRoot,
          `.graft-case-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        );
        fs.renameSync(oldDst, tmpDst);
        removeEmptyParents(path.dirname(oldDst), dstRoot);
        fs.mkdirSync(path.dirname(newDst), { recursive: true });
        fs.renameSync(tmpDst, newDst);
      }
      // If an untracked local file kept the old-cased parent dir alive on APFS/NTFS, don't spin forever!
      if (!exactPathExists(dstRoot, newRel)) {
        const skipKey = `case-dir-blocked:${oldRel}->${newRel}`;
        if (lastSkippedKey.get(newRel) !== skipKey) {
          lastSkippedKey.set(newRel, skipKey);
          onEvent({ type: "skipped-dirty", mount: name, file: newRel });
        }
        return false;
      }
      if (knownHashes.has(oldRel)) {
        const h = knownHashes.get(oldRel)!;
        knownHashes.delete(oldRel);
        knownHashes.set(newRel, h);
      }
      lastSkippedKey.delete(oldRel);
      lastSkippedKey.delete(newRel);
      const commit = getHeadCommit(srcRepoDir) || "local";
      const upBuf = fs.readFileSync(assertSafeSubpath(srcRoot, newRel, "source file"));
      const upHash = hashCanonicalBuffer(upBuf, newRel, { stripHeader });
      persistManifestIfRequested(newRel, upHash, commit, { renamedFrom: oldRel });
      onEvent({ type: "synced", mount: name, file: newRel });
      return true;
    };

    const syncOne = (relRaw: string): void => {
      const rel = relRaw.replace(/\\/g, "/");
      if (!matchesPatterns(rel, mount.include, mount.exclude)) return;

      const srcPath = assertSafeSubpath(srcRoot, rel, "source file");
      const dstPath = assertSafeSubpath(dstRoot, rel, "destination file");
      assertNoSymlinkSegments(srcRepoDir, srcPath, "source file");
      assertNoSymlinkSegments(cwd, dstPath, "destination file");

      if (!exactPathExists(srcRoot, rel)) {
        // Check if `rel` was case-only renamed upstream to another regular file (e.g. `Foo.ts` -> `foo.ts`)
        const newCaseRel = findCaseInsensitiveMatch(srcRoot, rel);
        if (newCaseRel && matchesPatterns(newCaseRel, mount.include, mount.exclude)) {
          let newCaseStat: fs.Stats | null = null;
          try {
            newCaseStat = fs.lstatSync(assertSafeSubpath(srcRoot, newCaseRel, "source file"));
          } catch {}
          if (newCaseStat && !newCaseStat.isSymbolicLink() && newCaseStat.isFile()) {
            if (exactPathExists(dstRoot, rel)) {
              performCaseRename(rel, newCaseRel);
            }
            return;
          }
        }

        if (exactPathExists(dstRoot, rel)) {
          let dstStat: fs.Stats;
          try {
            dstStat = fs.lstatSync(dstPath);
          } catch {
            return;
          }
          if (!dstStat.isFile()) {
            const wasSkipped = lastSkippedKey.delete(rel) || forkedSkippedKey.delete(rel);
            knownHashes.delete(rel);
            lastSeenFiles.delete(rel);
            if (wasSkipped && updateManifest) {
              persistManifestIfRequested(rel, null, null, { removed: true });
            }
            return;
          }
          const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel, { stripHeader });
          const expectedHash = knownHashes.get(rel);
          const forkedModified = isForkedFile(rel, mount) && (!expectedHash || localHash !== expectedHash);
          if (!forkedModified && (localHash === expectedHash || force)) {
            fs.unlinkSync(dstPath);
            removeEmptyParents(path.dirname(dstPath), dstRoot);
            knownHashes.delete(rel);
            lastSeenFiles.delete(rel);
            lastSkippedKey.delete(rel);
            forkedSkippedKey.delete(rel);
            persistManifestIfRequested(rel, null, null, { removed: true });
            onEvent({ type: "removed", mount: name, file: rel });
          } else {
            const skipKey = `deleted:${localHash}`;
            const tracker = forkedModified ? forkedSkippedKey : lastSkippedKey;
            if (tracker.get(rel) !== skipKey) {
              tracker.set(rel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: rel });
            }
          }
        } else {
          const wasSkipped = lastSkippedKey.delete(rel) || forkedSkippedKey.delete(rel);
          knownHashes.delete(rel);
          lastSeenFiles.delete(rel);
          if (wasSkipped && updateManifest) {
            persistManifestIfRequested(rel, null, null, { removed: true });
          }
        }
        return;
      }

      // If destination currently holds a differently-cased regular file (`Foo.ts` when upstream now has `foo.ts`), rename it first!
      if (!exactPathExists(dstRoot, rel)) {
        const oldCaseRel = findCaseInsensitiveMatch(dstRoot, rel);
        if (oldCaseRel && !exactPathExists(srcRoot, oldCaseRel)) {
          let oldCaseStat: fs.Stats | null = null;
          try {
            oldCaseStat = fs.lstatSync(assertSafeSubpath(dstRoot, oldCaseRel, "destination file"));
          } catch {}
          if (oldCaseStat && !oldCaseStat.isSymbolicLink() && oldCaseStat.isFile()) {
            const renamed = performCaseRename(oldCaseRel, rel);
            if (!renamed) return;
          }
        }
      }

      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(srcPath);
      } catch {
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return;

      let upBuf: Buffer;
      try {
        upBuf = fs.readFileSync(srcPath);
      } catch {
        return;
      }
      const upHash = hashCanonicalBuffer(upBuf, rel, { stripHeader });

      // Handle File -> Dir replacement (including case-changed `Foo` -> `foo/bar.ts`):
      // resolve exact on-disk casing so knownHashes matches cleanly!
      const blockingFile = findBlockingFileAncestor(dstRoot, dstPath);
      if (blockingFile) {
        const rawBlockRel = path.relative(dstRoot, blockingFile).replace(/\\/g, "/");
        const blockRel = exactPathExists(dstRoot, rawBlockRel)
          ? rawBlockRel
          : findCaseInsensitiveMatch(dstRoot, rawBlockRel) || rawBlockRel;
        const exactBlockingPath = assertSafeSubpath(dstRoot, blockRel, "destination file");
        const blockHash = hashCanonicalBuffer(fs.readFileSync(exactBlockingPath), blockRel, { stripHeader });
        const expectedBlock = knownHashes.get(blockRel);
        const blockForkedModified = isForkedFile(blockRel, mount) && (!expectedBlock || blockHash !== expectedBlock);
        if (!blockForkedModified && (force || (expectedBlock && blockHash === expectedBlock))) {
          fs.unlinkSync(exactBlockingPath);
          removeEmptyParents(path.dirname(exactBlockingPath), dstRoot);
          knownHashes.delete(blockRel);
          lastSkippedKey.delete(blockRel);
          forkedSkippedKey.delete(blockRel);
          persistManifestIfRequested(blockRel, null, null, { removed: true });
          onEvent({ type: "removed", mount: name, file: blockRel });
        } else {
          const skipKey = `file-ancestor:${blockHash}`;
          const tracker = blockForkedModified ? forkedSkippedKey : lastSkippedKey;
          if (tracker.get(rel) !== skipKey) {
            tracker.set(rel, skipKey);
            onEvent({ type: "skipped-dirty", mount: name, file: rel });
          }
          return;
        }
      }

      let actualDstRel: string | null = null;
      if (exactPathExists(dstRoot, rel)) {
        actualDstRel = rel;
      } else {
        const caseCandidate = findCaseInsensitiveMatch(dstRoot, rel);
        // Never treat a live upstream path (`Foo/` still exists in `srcRoot` on case-sensitive Linux) as a Dir->File swap target!
        if (caseCandidate && !exactPathExists(srcRoot, caseCandidate)) {
          actualDstRel = caseCandidate;
        }
      }
      const actualDstPath = actualDstRel ? assertSafeSubpath(dstRoot, actualDstRel, "destination file") : dstPath;
      if (actualDstRel) {
        let dstStat: fs.Stats | null;
        try {
          dstStat = fs.lstatSync(actualDstPath);
        } catch {
          dstStat = null;
        }
        if (dstStat?.isDirectory()) {
          // Handle Dir -> File swap cleanly (including case-changed `Foo/` -> `foo`) in BOTH `fs` and `--poll` modes:
          // if every file inside `actualDstPath` is a clean tracked file whose upstream counterpart is gone, clear it!
          const insideFiles = walkFilteredFiles(actualDstPath);
          const hasModifiedForkInside = insideFiles.some((subRel) => {
            const fullRel = `${actualDstRel}/${subRel}`;
            if (!isForkedFile(fullRel, mount)) return false;
            const expectedSub = knownHashes.get(fullRel);
            const actualSubHash = hashCanonicalBuffer(
              fs.readFileSync(path.join(actualDstPath, subRel)),
              fullRel,
              { stripHeader },
            );
            return !expectedSub || actualSubHash !== expectedSub;
          });
          let canReplaceDir = !hasModifiedForkInside && (force || fs.readdirSync(actualDstPath).length === 0);
          if (!canReplaceDir && insideFiles.length > 0) {
            let allCleanTracked = true;
            // Also verify no untracked hidden/excluded files exist inside actualDstPath
            const allEntriesCount = (function countAllFiles(d: string): number {
              let n = 0;
              for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                if (e.isSymbolicLink()) return -1;
                const full = path.join(d, e.name);
                if (e.isDirectory()) {
                  const sub = countAllFiles(full);
                  if (sub < 0) return -1;
                  n += sub;
                } else {
                  n += 1;
                }
              }
              return n;
            })(actualDstPath);
            if (allEntriesCount !== insideFiles.length) {
              allCleanTracked = false;
            } else {
              for (const subRel of insideFiles) {
                const fullRel = `${actualDstRel}/${subRel}`;
                const expectedSub = knownHashes.get(fullRel);
                const actualSubHash = hashCanonicalBuffer(
                  fs.readFileSync(path.join(actualDstPath, subRel)),
                  fullRel,
                  { stripHeader },
                );
                if (!expectedSub || actualSubHash !== expectedSub) {
                  allCleanTracked = false;
                  break;
                }
              }
            }
            if (allCleanTracked) {
              for (const subRel of insideFiles) {
                const fullRel = `${actualDstRel}/${subRel}`;
                knownHashes.delete(fullRel);
                lastSkippedKey.delete(fullRel);
                persistManifestIfRequested(fullRel, null, null, { removed: true });
                onEvent({ type: "removed", mount: name, file: fullRel });
              }
              canReplaceDir = true;
            }
          }
          if (canReplaceDir) {
            // Also clean up tracked nested entries in knownHashes & graft.json even when `force: true`!
            for (const subRel of insideFiles) {
              const fullRel = `${actualDstRel}/${subRel}`;
              const hadTracked = knownHashes.delete(fullRel);
              lastSkippedKey.delete(fullRel);
              if (hadTracked) {
                persistManifestIfRequested(fullRel, null, null, { removed: true });
                onEvent({ type: "removed", mount: name, file: fullRel });
              }
            }
            fs.rmSync(actualDstPath, { recursive: true, force: true });
            removeEmptyParents(path.dirname(actualDstPath), dstRoot);
          } else {
            const skipKey = `dir-conflict:${upHash}`;
            if (lastSkippedKey.get(rel) !== skipKey) {
              lastSkippedKey.set(rel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: rel });
            }
            return;
          }
        } else if (dstStat?.isFile() && actualDstRel === rel) {
          const localHash = hashCanonicalBuffer(fs.readFileSync(dstPath), rel, { stripHeader });
          if (localHash === upHash) {
            const wasSkipped = lastSkippedKey.delete(rel);
            forkedSkippedKey.delete(rel);
            const prevKnown = knownHashes.get(rel);
            knownHashes.set(rel, upHash);
            if (updateManifest && (wasSkipped || prevKnown !== upHash)) {
              const headCommit = getHeadCommit(srcRepoDir) || "local";
              persistManifestIfRequested(rel, upHash, headCommit);
            }
            return;
          }
          const expectedHash = knownHashes.get(rel);
          const forkedModified = isForkedFile(rel, mount) && (!expectedHash || localHash !== expectedHash);
          if (forkedModified) {
            const skipKey = `${upHash}:${localHash}`;
            if (forkedSkippedKey.get(rel) !== skipKey) {
              forkedSkippedKey.set(rel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: rel });
            }
            return;
          }
          if ((!expectedHash || localHash !== expectedHash) && !force) {
            const skipKey = `${upHash}:${localHash}`;
            if (lastSkippedKey.get(rel) !== skipKey) {
              lastSkippedKey.set(rel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: rel });
            }
            return;
          }
        }
      }

      const badAnc = findMismatchedAncestorDir(dstRoot, rel);
      if (badAnc) {
        const skipKey = `case-dir-blocked:${badAnc}->${rel}`;
        if (lastSkippedKey.get(rel) !== skipKey) {
          lastSkippedKey.set(rel, skipKey);
          onEvent({ type: "skipped-dirty", mount: name, file: rel });
        }
        return;
      }

      lastSkippedKey.delete(rel);
      forkedSkippedKey.delete(rel);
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
      lastErrorKey.delete(rel);
      persistManifestIfRequested(rel, upHash, commit);
      onEvent({ type: "synced", mount: name, file: rel });
    };

    let mode: "fs" | "poll" = pollIntervalMs > 0 ? "poll" : "fs";
    let lastSeenFiles = new Set<string>(walkUpstreamFiles());
    let sourceMissing = false;

    const runSyncPass = (): void => {
      try {
        if (!fs.existsSync(srcRoot)) {
          if (!sourceMissing) {
            sourceMissing = true;
            onEvent({ type: "source-missing", mount: name, srcRoot });
          }
          return;
        }
        if (sourceMissing) {
          sourceMissing = false;
          onEvent({ type: "source-restored", mount: name, srcRoot });
        }
        const currentFiles = walkUpstreamFiles();
        const currentSet = new Set(currentFiles);
        const currentLowerMap = new Map<string, string>();
        for (const rel of currentFiles) {
          const lower = rel.toLowerCase();
          if (!currentLowerMap.has(lower)) currentLowerMap.set(lower, rel);
        }

        let tickNeedsManifestCheck = false;

        // Reconcile any previously skipped deletions or transient dir-conflicts once upstream deletes the file!
        for (const skippedRel of [...lastSkippedKey.keys()]) {
          if (!currentSet.has(skippedRel)) {
            let isDstRegularFile = false;
            if (exactPathExists(dstRoot, skippedRel)) {
              try {
                isDstRegularFile = fs.lstatSync(path.join(dstRoot, skippedRel)).isFile();
              } catch {}
            }
            if (!isDstRegularFile) {
              lastSkippedKey.delete(skippedRel);
              knownHashes.delete(skippedRel);
              tickNeedsManifestCheck = true;
            }
          }
        }

        // Batch two-phase case-only renames FIRST across `lastSeenFiles`, `dstRoot` files, and tracked `knownHashes`
        // so multi-file directory case renames (`Components/*` -> `components/*`) work even if renamed before watch started!
        const dstExistingFiles = fs.existsSync(dstRoot) ? walkFilteredFiles(dstRoot, mount) : [];
        const candidateOldFiles = new Set([...lastSeenFiles, ...dstExistingFiles, ...knownHashes.keys()]);
        const batchCaseOldSet = new Set<string>();
        const blockedCaseNewSet = new Set<string>();

        // Pre-compute every file that will vacate old-cased dirs (case renames + clean upstream deletions)
        const preCandidates: Array<{ oldRel: string; newRel: string; oldDst: string; newDst: string }> = [];
        for (const oldRel of candidateOldFiles) {
          if (currentSet.has(oldRel)) continue;
          const newRel = currentLowerMap.get(oldRel.toLowerCase());
          if (!newRel || newRel === oldRel || exactPathExists(dstRoot, newRel)) continue;
          // Never rename an untracked consumer-only file unless --force is enabled!
          if (!force && !knownHashes.has(oldRel)) continue;
          const oldDst = assertSafeSubpath(dstRoot, oldRel, "destination file");
          const newDst = assertSafeSubpath(dstRoot, newRel, "destination file");
          assertNoSymlinkSegments(cwd, oldDst, "destination file");
          assertNoSymlinkSegments(cwd, newDst, "destination file");
          if (!exactPathExists(dstRoot, oldRel)) continue;
          let oldStat: fs.Stats | null = null;
          try {
            oldStat = fs.lstatSync(oldDst);
          } catch {}
          if (oldStat && !oldStat.isSymbolicLink() && oldStat.isFile()) {
            preCandidates.push({ oldRel, newRel, oldDst, newDst });
          }
        }

        const vacatingSet = new Set(preCandidates.map((c) => c.oldRel));
        const deletionCandidates = new Set([...lastSeenFiles, ...lastSkippedKey.keys(), ...forkedSkippedKey.keys(), ...knownHashes.keys()]);
        for (const oldRel of deletionCandidates) {
          if (currentSet.has(oldRel) || vacatingSet.has(oldRel)) continue;
          if (!exactPathExists(dstRoot, oldRel)) continue;
          try {
            const p = assertSafeSubpath(dstRoot, oldRel, "destination file");
            if (!fs.lstatSync(p).isFile()) continue;
            const lh = hashCanonicalBuffer(fs.readFileSync(p), oldRel, { stripHeader });
            const expectedOld = knownHashes.get(oldRel);
            const oldForkedModified = isForkedFile(oldRel, mount) && (!expectedOld || lh !== expectedOld);
            if (!oldForkedModified && (force || lh === expectedOld)) {
              vacatingSet.add(oldRel);
            }
          } catch {}
        }

        const readyRenames: Array<{ oldRel: string; newRel: string; oldDst: string; newDst: string }> = [];
        for (const item of preCandidates) {
          const blocker = findDirCaseBlocker(dstRoot, item.oldRel, item.newRel, vacatingSet);
          if (blocker) {
            batchCaseOldSet.add(item.oldRel);
            blockedCaseNewSet.add(item.newRel);
            const skipKey = `case-dir-blocked:${item.oldRel}->${item.newRel}`;
            if (lastSkippedKey.get(item.newRel) !== skipKey) {
              lastSkippedKey.set(item.newRel, skipKey);
              onEvent({ type: "skipped-dirty", mount: name, file: item.newRel });
            }
            continue;
          }
          // If this path was previously blocked and the blocker is now gone, unblock it immediately!
          if (lastSkippedKey.get(item.newRel)?.startsWith("case-dir-blocked:")) {
            lastSkippedKey.delete(item.newRel);
          }
          readyRenames.push(item);
        }

        const stagedBatchRenames: Array<{
          oldRel: string;
          newRel: string;
          oldDst: string;
          newDst: string;
          tmpDst: string;
          restored: boolean;
        }> = [];
        try {
          for (const item of readyRenames) {
            const tmpDst = path.join(
              dstRoot,
              `.graft-case-${process.pid}-${Date.now()}-${stagedBatchRenames.length}-${Math.random().toString(16).slice(2, 8)}`,
            );
            fs.renameSync(item.oldDst, tmpDst);
            batchCaseOldSet.add(item.oldRel);
            stagedBatchRenames.push({ ...item, tmpDst, restored: false });
          }

          // Process remaining true deletions (including previously-skipped dirty deletions now reverted to clean!)
          // BEFORE restoring batch case renames so deleted siblings empty old dirs too!
          for (const oldRel of deletionCandidates) {
            if (!currentSet.has(oldRel) && !batchCaseOldSet.has(oldRel)) {
              try {
                syncOne(oldRel);
              } catch (err) {
                reportErrorOnce(oldRel, err);
              }
            }
          }

          // Finish batch two-phase case renames
          if (stagedBatchRenames.length > 0) {
            for (const item of stagedBatchRenames) {
              removeEmptyParents(path.dirname(item.oldDst), dstRoot);
            }
            for (const item of stagedBatchRenames) {
              fs.mkdirSync(path.dirname(item.newDst), { recursive: true });
              fs.renameSync(item.tmpDst, item.newDst);
              item.restored = true;
              if (!exactPathExists(dstRoot, item.newRel)) {
                blockedCaseNewSet.add(item.newRel);
                const skipKey = `case-dir-blocked:${item.oldRel}->${item.newRel}`;
                if (lastSkippedKey.get(item.newRel) !== skipKey) {
                  lastSkippedKey.set(item.newRel, skipKey);
                  onEvent({ type: "skipped-dirty", mount: name, file: item.newRel });
                }
                continue;
              }
              if (knownHashes.has(item.oldRel)) {
                const h = knownHashes.get(item.oldRel)!;
                knownHashes.delete(item.oldRel);
                knownHashes.set(item.newRel, h);
              }
              lastSkippedKey.delete(item.oldRel);
              lastSkippedKey.delete(item.newRel);
              onEvent({ type: "synced", mount: name, file: item.newRel });
              tickNeedsManifestCheck = true;
            }
          }
        } catch (err) {
          for (const item of stagedBatchRenames) {
            if (!item.restored && fs.existsSync(item.tmpDst)) {
              try {
                fs.mkdirSync(path.dirname(item.oldDst), { recursive: true });
                fs.renameSync(item.tmpDst, item.oldDst);
              } catch {}
            }
          }
          throw err;
        }

        for (const rel of currentFiles) {
          if (blockedCaseNewSet.has(rel)) continue;
          try {
            syncOne(rel);
          } catch (err) {
            reportErrorOnce(rel, err);
          }
        }
        lastSeenFiles = currentSet;

        // Flush deferred manifest updates once per tick (handles resolved deletions, batch renames, empty mounts, and post-commit recovery!)
        if (updateManifest && (tickNeedsManifestCheck || warnedDirtyManifest)) {
          const commit = getHeadCommit(srcRepoDir) || "local";
          persistManifestIfRequested("", null, commit, { removed: true });
        }
      } catch (err) {
        reportErrorOnce("*", err);
      }
    };

    if (pollIntervalMs > 0) {
      const iv = setInterval(runSyncPass, pollIntervalMs);
      intervals.push(iv);
    } else {
      const pendingDirtyPaths = new Set<string>();
      let needsFullPass = false;
      const startPollingFallback = () => {
        mode = "poll";
        const iv = setInterval(runSyncPass, 350);
        intervals.push(iv);
      };
      try {
        const watcher = fs.watch(srcRoot, { recursive: true }, (_eventType, filename) => {
          if (!filename) {
            needsFullPass = true;
          } else {
            const rel = String(filename).replace(/\\/g, "/");
            // Ignore in-place saves to excluded regular files (e.g. *.test.ts, .DS_Store) without triggering a full walk
            if (!needsFullPass && !sourceMissing && !lastSeenFiles.has(rel) && !knownHashes.has(rel) && !matchesPatterns(rel, mount.include, mount.exclude)) {
              try {
                const candidate = assertSafeSubpath(srcRoot, rel, "source file");
                if (exactPathExists(srcRoot, rel) && fs.lstatSync(candidate).isFile()) {
                  return;
                }
              } catch {
                // fall through to normal handling
              }
            }
            let fastPathOk = false;
            if (!needsFullPass && !sourceMissing && !warnedDirtyManifest && lastSeenFiles.has(rel) && pendingDirtyPaths.size < 32) {
              try {
                const candidate = assertSafeSubpath(srcRoot, rel, "source file");
                if (exactPathExists(srcRoot, rel)) {
                  const st = fs.lstatSync(candidate);
                  if (!st.isSymbolicLink() && st.isFile()) {
                    pendingDirtyPaths.add(rel);
                    fastPathOk = true;
                  }
                }
              } catch {
                // fall back to full sync pass
              }
            }
            if (!fastPathOk) {
              needsFullPass = true;
            }
          }
          const passKey = `${name}:*`;
          if (timers.has(passKey)) clearTimeout(timers.get(passKey));
          timers.set(
            passKey,
            setTimeout(() => {
              timers.delete(passKey);
              if (needsFullPass || sourceMissing || warnedDirtyManifest || pendingDirtyPaths.size === 0) {
                needsFullPass = false;
                pendingDirtyPaths.clear();
                runSyncPass();
              } else {
                const batch = [...pendingDirtyPaths];
                pendingDirtyPaths.clear();
                for (const rel of batch) {
                  try {
                    syncOne(rel);
                  } catch (err) {
                    reportErrorOnce(rel, err);
                  }
                }
              }
            }, 50),
          );
        });
        watcher.on("error", (err) => {
          reportErrorOnce("*", err);
        });
        watchers.push(watcher);
        // In `fs` mode, `git commit` only mutates `.git/`, not `srcRoot`.
        // While a manifest update is deferred due to dirty upstream git state, poll lightly until committed!
        if (updateManifest && isGitRepo(srcRepoDir)) {
          const deferredIv = setInterval(() => {
            if (!warnedDirtyManifest) return;
            runSyncPass();
          }, 250);
          intervals.push(deferredIv);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
          startPollingFallback();
        } else {
          throw err;
        }
      }
    }

    onEvent({ type: "watching", mount: name, srcRoot, dstRoot, mode, resolvedVia });
  }
  } catch (err) {
    closeAll();
    throw err;
  }

  return {
    close: closeAll,
  };
}
