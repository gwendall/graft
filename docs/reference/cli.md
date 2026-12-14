# CLI Reference

Binary names: `graft` or `graft-sync` (via `npm install -g graft-sync`, `npx graft-sync`, or `bunx graft-sync`).

All commands accept `--cwd <dir>` (default: auto-discovers the nearest `graft.json` or Git repository root).

## Commands Overview

```bash
graft add <name> --repo <spec> --from <src> --to <dst> [options]
graft pull [name] [--no-fetch] [--from-local] [--force] [--json]
graft push [name] [--branch <name>] [--commit <msg>] [--remote] [--force-push] [--dry-run] [--force] [--json]
graft reconcile [name] [--mode <both|pull|push>] [--branch-prefix <prefix>] [--commit <msg>] [--remote] [--allow-deletes] [--verify <cmd>] [--pr-body <file>] [--dry-run] [--no-fetch] [--json]
graft status [name] [--fetch] [--from-local] [--json]
graft check [name] [--fetch] [--from-local] [--json]
graft doctor [--fetch] [--json]
graft watch [name] [--poll [ms]] [--update-manifest] [--force]
graft link <repo-or-mount> <local-path> [--project]
graft unlink <repo-or-mount> [--project]
graft links [--json]
graft cache [info|clean] [repo-or-key] [--json]
graft remove <name> [--delete-files]
```

## Command Details

### `graft add <name>`

Registers a new mount in `graft.json` and immediately pulls it.

| Flag | Description |
|---|---|
| `--repo <spec>` | Upstream repository (`owner/repo`, `gitlab:...`, `bitbucket:...`, `codeberg:...`, `srht:...`, `azure:...`, or any HTTPS/SSH Git URL). |
| `--from <path>` | Relative folder inside upstream repo (or `.` for repo root). |
| `--to <path>` | Destination folder inside consumer repo. |
| `--ref <ref>` | Branch, Git tag, or immutable 40-char commit SHA (default: auto-detected default branch). |
| `--local <dir>` | Optional local checkout path saved privately in `.graft.local.json` (never committed). |
| `--include <glob>` | Repeatable glob restricting synced files. |
| `--exclude <glob>` | Repeatable glob excluding files (e.g. `**/*.test.*`). |
| `--fork <glob>` | Repeatable glob marking intentional local forks (3-way merged on pull, never pushed upstream, stays green in `check`). |
| `--mode <both\|pull>` | `both` (default) or `pull` (pull-only; refuses `push` unless `--force`). |
| `--no-header` | Omit `@graft-source` provenance headers. |
| `--from-local` | Read directly from a local working directory (including uncommitted WIP). |
| `--force` | Replace an existing mount or conflicting file at `--to`. |

### `graft pull [name]`

Pulls upstream updates using zero-worktree Git reads and real Git 3-way merge when both sides changed.

- `--no-fetch`: skip network fetch and use cached / local refs offline.
- `--from-local`: read uncommitted working-tree files from a linked local checkout instead of the clean tracked Git `ref`.
- `--force`: overwrite local edits instead of 3-way merging.
- `--json`: machine-readable JSON output.

### `graft push [name]`

Pushes local consumer edits back to upstream with `@graft-source` headers cleanly stripped.

- `--branch <name>`: commit into a dedicated branch via an isolated ephemeral Git worktree (never disturbs your main checkout).
- `--commit <msg>`: commit message (required for bare/remote-cache pushes or isolated worktree commits).
- `--remote`: push the committed branch to `origin` and print the ready-to-click PR/MR URL.
- `--force-push`: force-push a non-protected PR branch (skips push if remote tree hash already matches).
- `--dry-run`: run full Phase 1 validation (staleness, `.gitignore`, origin check) without mutating disk or remote.
- `--force`: override staleness or `--mode pull` guards.
- `--json`: machine-readable JSON output.

### `graft reconcile [name]`

Autonomous bidirectional sync designed for CI schedules and AI agents: inspects each mount, pulls/merges upstream changes, runs `--verify`, and pushes clean consumer fixes to deterministic upstream PR branches (`graft/reconcile/<mount>`).

- `--mode <both|pull|push>`: restrict reconciliation direction (default: `both`).
- `--branch-prefix <prefix>`: custom prefix for upstream PR branches (default: `graft/reconcile`).
- `--remote`: push PR branches to `origin`.
- `--verify <cmd>`: shell verification gate run **before** any remote push (e.g. `"pnpm test"`). Exits `3` if verification fails, pushing zero commits upstream.
- `--pr-body <file>`: write the generated GitHub Flavored Markdown PR body (upstream changelog, public export diff, `peerDependencies` & `nativeRebuild` notices, conflicts, verification output) directly to `<file>`.
- `--allow-deletes`: allow pushing file deletions upstream (blocked by default during autonomous reconcile for safety).
- `--dry-run`, `--no-fetch`, `--json` (JSON output includes `stagedPaths`, `prTitle`, `prBody`, `hasPeerDependencyIssues`, `requiresNativeRebuild`, and per-mount `changelog` / `exportDiff` / `peerDependencies`).

### `graft status` / `graft check` / `graft doctor`

- `graft status [name]`: compact human-readable table showing each mount's state (`in-sync`, `behind`, `local-edits`, `diverged`, `forked`, `conflicted`, `local-clean`), resolution source, and file counts. Add `--fetch` to check live remote heads.
- `graft check [name]`: CI drift gate that exits `0` when all mounts are in-sync (ignoring `--fork` files) and `1` on drift or conflicts.
- `graft doctor`: full workspace health audit (manifest validity, links, cache health, symlink checks, upstream reachability).

### `graft watch [name]`

Live-mirrors local linked upstream edits into the consumer repo in `<50ms` using real atomic file writes (zero symlinks).

- `--poll [ms]`: deterministic polling mode for Docker, WSL2, NFS, or Syncthing (e.g. `--poll 350`).
- `--update-manifest`: update `graft.json` automatically for non-Git or cleanly committed upstreams.
- `--force`: overwrite dirty local consumer edits.

### `graft link` / `graft unlink` / `graft links`

Manages private local checkout mappings without touching `graft.json`.

- `graft link <owner/repo> <path>`: saves machine-global mapping in `~/.config/graft/links.json`.
- `graft link <mount> <path> --project`: saves project-local mapping in `.graft.local.json` (auto-excluded via `.git/info/exclude`).

### `graft cache [info|clean]`

Inspects or prunes the bare blobless remote Git cache under `~/.cache/graft`.

- `graft cache` / `graft cache info [--json]`: shows every cached repository, mode (`bare/blobless`), size on disk, and lock status.
- `graft cache clean [repo-or-key] [--json]`: safely removes unused or targeted cache entries under atomic locks.

### `graft remove <name>`

Removes a mount from `graft.json` and `.graft.local.json`. Pass `--delete-files` to also remove the synced directory (default keeps your committed files intact for zero lock-in).

## Deterministic Exit Codes

| Code | Meaning |
|---|---|
| `0` | Clean / in-sync / converged (and `--verify` passed). |
| `1` | Structural, source, drift (`graft check`), or runtime error. |
| `2` | Merge conflict markers (`<<<<<<< / ======= / >>>>>>>`) written during `pull` or `reconcile`. |
| `3` | `--verify "<cmd>"` failed during `graft reconcile` (zero commits pushed upstream). |
