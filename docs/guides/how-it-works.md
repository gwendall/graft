# How It Works

`graft` is engineered around a simple principle: **Network-First Source-Synced Vendoring**. Every file synced into your consumer repository is an ordinary, committed source file with zero runtime lock-in.

```text
  upstream Git repo (any Git host)                     consumer repo (your app)
  packages/ui/src/                                     src/vendor/ui-kit/
  ├── Lightbox.tsx  ───── graft pull (3-way merge) ──▶ ├── Lightbox.tsx  (@graft-source ...)
  ├── tokens.ts     ◀──── graft push --remote (PR!) ── └── tokens.ts     (local bugfix!)
  └── Composer.tsx  ───── graft watch (<50ms, opt.) ─▶ └── Composer.tsx  (optional local link)
```

## 1. Zero-Worktree Direct Git Tree Reads

When inspecting status (`graft status`, `graft check`) or pulling from a Git repository, `graft` reads files directly from Git's object database (`git ls-tree -r -z` + byte-budgeted `git cat-file --batch`) instead of checking out a full working tree.

- Never modifies your upstream checkout's active branch or dirty work-in-progress (`WIP`).
- Scales effortlessly to massive monorepos: inspecting a 50-file mount inside a 100,000-file repository takes milliseconds.

## 2. Bare Blobless Partial-Clone Cache

For mounts without a local checkout, `graft` maintains a bare partial clone (`git clone --bare --filter=blob:none`) under `${GRAFT_CACHE_DIR:-~/.cache/graft}/repos/<hash>`.

- **Only downloads the exact blobs inside `mount.from`**: a 4 MB unused video or dataset elsewhere in the upstream repository is never fetched over the network.
- **Automatic fallback**: legacy Git servers that disable `uploadpack.allowFilter` gracefully fall back to standard shallow fetches.
- **Process-locked**: concurrent CLI invocations coordinate safely via atomic lock files with stale dead-PID reclamation.
- Inspect or prune anytime via `graft cache` / `graft cache clean`.

## 3. Remote-First Freshness for Linked Local Checkouts

When you link a local checkout (`graft link owner/repo ~/code/repo`), `graft pull` and `graft status --fetch` perform a **non-destructive `git fetch origin`** into `refs/remotes/origin/<ref>` without ever touching your checked-out branch or uncommitted changes:

- If `origin/<ref>` is ahead of your local branch, `graft` reads the fresher `origin/<ref>` automatically.
- If your local branch has unpushed commits ahead of `origin/<ref>`, `graft` reads your local commits.
- If local and remote diverged, `graft` warns clearly and lets you reconcile.
- Offline or want to test uncommitted WIP? Pass `--no-fetch` or `--from-local`.

## 4. Canonical Header-Stripped Hashing

Every file entry in `graft.json` stores a SHA-256 hash computed over the **canonical body**:

1. Any `@graft-source` provenance header is stripped.
2. Line endings are normalized (`CRLF` → `LF`), so Windows, macOS, and Linux produce identical lockfiles.
3. Unchanged files never get their header commit SHA rewritten on `graft pull` (zero phantom Git diffs!).

## 5. Real Git 3-Way Merge + Deep Ancestor Recovery

When both upstream and your consumer repo edit the same file:

1. `graft` locates the exact base revision (`fileCommits[rel]` or `mount.commit`).
2. Even if your shallow cache (`--depth 20`) is 100+ commits behind, `graft` automatically fetches the missing ancestor commit (`git fetch --depth 1 origin <sha>` or `--unshallow`).
3. `graft` runs `git merge-file -p`, preserving your consumer's CRLF line endings and POSIX `+x` executable bits.
4. Non-overlapping edits merge cleanly (`exit 0`). True line conflicts emit standard `<<<<<<< / ======= / >>>>>>>` markers and exit with code `2`.

## 6. Worktree-Isolated Push & Unmerged-PR Protection

When you run `graft push <mount> --branch graft/fix --commit "..." --remote`:

- `graft` opens a sparse ephemeral worktree (`--no-checkout` + `read-tree HEAD` + `--literal-pathspecs` so Next.js/Expo `[id]` routes work cleanly).
- On partial clones, commits use `git write-tree --missing-ok` + `git commit-tree` (respecting `commit.gpgsign`) so untouched blobs are never fetched during a push.
- `graft.json` stays locked to your tracked `ref` (`main`) until the PR actually merges, so running `graft pull` before your PR lands never clobbers your pending fix.

## 7. Syntax-Aware, Prologue-Preserving Provenance Headers

`graft` automatically chooses the right comment syntax and preserves critical file prologues:

| File Types | Comment Style | Preserved Prologues |
|---|---|---|
| TS, JS, TSX, JSX, Swift, Rust, Go, Java, Kotlin, C/C++, Dart, Zig, Prisma, JSONC | `// ...` | `'use client'`, `'use server'`, `/// <reference>`, `//go:build`, `// @flow`, `@jest-environment` |
| Python, Shell, Ruby, YAML, TOML, GraphQL | `# ...` | `#!/usr/bin/env ...`, `# -*- coding: utf-8 -*-` (PEP 263) |
| CSS, SCSS, Less | `/* ... */` | `@charset "..."` |
| SQL, Lua | `-- ...` | None |
| HTML, XML, SVG, Markdown, Vue, Svelte | `<!-- ... -->` | YAML frontmatter (`---`), `<?xml ...?>`, `<!DOCTYPE ...>` |
| MDX | `{/* ... */}` | YAML frontmatter |
| `.json`, empty files, binary / non-UTF-8 files | *Untouched* | UTF-8 BOM preserved verbatim |

## Measured Speed (1,000-File Stress Benchmark)

Measured on 1,000 mixed files (TypeScript, CSS, JSON, binary) across 50 nested directories:

| Operation | Node 22 (macOS) | Bun (macOS) |
|---|---|---|
| `graft add` (1,000 files + lockfile + headers) | **~414 ms** | **~513 ms** |
| `graft check` (full SHA-256 drift audit) | **~216 ms** | **~185 ms** |
| `graft pull` (10 upstream updates + 5 Git 3-way merges) | **~677 ms** | **~817 ms** |
| `graft push` (5 local fixes upstream + commit) | **~202 ms** | **~310 ms** |
