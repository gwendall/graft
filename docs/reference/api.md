# Programmatic JS / TypeScript API

`graft-sync` is pure ESM with zero runtime dependencies and ships strict TypeScript declarations (`src/index.d.ts`).

```bash
npm install graft-sync
```

## Quick Example

```ts
import {
  addMount,
  pullMount,
  pushMount,
  reconcileMounts,
  checkMounts,
  doctorMounts,
  watchMounts,
  linkRepo,
  inspectCache,
  cleanCache,
  removeMount,
} from "graft-sync";

// 1. Add and pull a remote mount (zero local clone needed)
addMount(cwd, {
  name: "ui-kit",
  repo: "acme/design-system",
  from: "packages/ui/src",
  to: "src/vendor/ui-kit",
  exclude: ["**/*.test.*"],
  forked: ["theme.ts"],
});

// 2. Pull upstream updates with real Git 3-way merge
const pulled = pullMount(cwd, { mountName: "ui-kit" });

// 3. Push local fixes back upstream via isolated worktree PR branch
const pushed = pushMount(cwd, {
  mountName: "ui-kit",
  branch: "graft/fix-composer",
  commitMessage: "fix(ui): smooth keyboard",
  remote: true,
});
console.log(pushed[0].prUrl);

// 4. Autonomous bidirectional reconcile with verification gate
const report = reconcileMounts(cwd, {
  remote: true,
  verify: "pnpm test",
});
console.log(report.exitCode, report.pushedUpstream);
```

## Exported Functions

### Core Sync Engine

| Function | Signature | Description |
|---|---|---|
| `addMount` | `addMount(cwd, opts: AddMountOptions): PullMountResult[]` | Registers a mount in `graft.json` and pulls it atomically (rolls back on failure). |
| `pullMount` | `pullMount(cwd, mountNameOrOpts?, opts?): PullMountResult[]` | Pulls updates with canonical hashing and real Git 3-way merge. |
| `pushMount` | `pushMount(cwd, mountNameOrOpts?, opts?): PushMountResult[]` | Two-phase validated push with optional worktree PR branch & remote push. |
| `reconcileMounts` | `reconcileMounts(cwd, mountNameOrOpts?, opts?): ReconcileReport` | Bidirectional reconcile with `--verify` gating and deterministic `exitCode` (`0/1/2/3`). |
| `checkMounts` | `checkMounts(cwd, opts?): CheckMountReport[]` | Computes full drift state (`in-sync`, `behind`, `local-edits`, `diverged`, `conflicted`, `broken`). |
| `doctorMounts` | `doctorMounts(cwd, opts?): DoctorReport` | Audits manifest, links, cache health, and upstream reachability. |
| `watchMounts` | `watchMounts(cwd, opts?: WatchOptions): { close(): void }` | Live local mirror (`fs` or `poll` mode) with structured `onEvent` callbacks. |
| `removeMount` | `removeMount(cwd, mountName, { deleteFiles? }?)` | Unmounts cleanly with optional file deletion. |

### Links & Forge Utilities

| Function | Description |
|---|---|
| `linkRepo(repoOrMount, localPath, { cwd?, projectLocal? }?)` | Registers a machine-global or project-local checkout link. |
| `unlinkRepo(repoOrMount, { cwd?, projectLocal? }?)` | Removes a local link. |
| `listLinks({ cwd? }?)` | Lists machine-global and project-local links with existence checks. |
| `normalizeRepoKey(repoSpec)` | Normalizes any GitHub, GHE, GitLab, Bitbucket, Codeberg, Gitea/Forgejo, Azure DevOps, CodeCommit, SourceHut, or self-hosted URL to one canonical key. |
| `expandRepoCandidates(repoSpec)` | Expands shorthands into ordered HTTPS/SSH clone URLs. |
| `formatPrUrl(remoteUrl, branch)` | Generates the forge-specific PR / Merge Request URL for any supported host. |
| `resolveSourceRepo(cwd, mount, opts?)` | Resolves a mount's source directory (local link or bare blobless cache). |
| `resolveLocalLink(cwd, mountName, mount, opts?)` | Resolves local overrides without touching remote cache. |

### Cache, Manifest & Provenance Helpers

| Function | Description |
|---|---|
| `inspectCache({ fast? }?)` / `cleanCache({ target?, pruneLocks? }?)` / `formatBytes(bytes)` | Inspect and prune `~/.cache/graft` safely under atomic locks. |
| `readManifest(cwd)` / `writeManifest(cwd, manifest)` / `findProjectRoot(startDir)` | Read, write, and discover `graft.json`. |
| `stampProvenanceHeader(...)` / `stripProvenanceHeader(...)` / `hasExpectedProvenanceHeader(...)` | Syntax-aware, prologue-preserving header helpers. |
| `hashCanonicalBuffer(buf, relPath, { stripHeader? }?)` / `hasConflictMarkers(buf, relPath?)` | Canonical CRLF-normalized SHA-256 hashing & conflict detection. |
| `threeWayMerge(base, ours, theirs, labels?)` | Runs `git merge-file -p` directly in memory. |
| `readGitTreeSnapshot(repoDir, ref, mountFrom, opts?)` | Zero-worktree Git tree reader with batch blob prefetching. |
| `withTempWorktree(repoDir, opts, fn)` / `withCacheLock(lockName, fn, opts?)` | Ephemeral sparse worktree & cross-process atomic lock primitives. |
