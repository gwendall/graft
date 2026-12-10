# Quickstart (2 Minutes)

Share any real source folder across Git repositories over HTTPS or SSH — **without migrating to a monorepo, publishing private npm packages, or cloning the upstream repo locally**.

## Prerequisites

- **Node.js >= 20** (or **Bun**)
- **Git** (`>= 2.25` recommended for blobless partial clones)
- **Zero runtime dependencies** — `graft-sync` is pure ESM and installs in seconds.

## 1. Install or Run Directly

```bash
# Run directly without installing globally
npx graft-sync --help

# Or install globally for fast repeated use
npm install -g graft-sync
graft --version

# Also works with Bun
bunx graft-sync --help
```

## 2. Mount a Folder from Any Git Repo

Inside your **consumer repository**, run `graft add`. No local clone of the upstream repository is needed — `graft` clones a tiny bare blobless cache (`--filter=blob:none`) and reads only the files inside `--from`.

```bash
graft add ui-kit \
  --repo acme/design-system \
  --from packages/ui/src \
  --to src/vendor/ui-kit \
  --exclude "**/*.{test,spec}.*" \
  --fork "theme.ts"
```

What just happened:

1. `src/vendor/ui-kit/` now contains **ordinary, committed source files** with a 2-line provenance header (`// @graft-source ...`).
2. `graft.json` records the exact upstream commit SHA and canonical SHA-256 hashes (no personal machine paths!).
3. `theme.ts` is marked as an **intentional fork**: it still receives upstream bugfixes via 3-way merge on other lines, stays green in `graft check`, and is never pushed back upstream.

## 3. Pull Upstream Updates (Real Git 3-Way Merge)

Whenever upstream moves forward, run:

```bash
graft pull
```

- If you didn't touch a file locally, it fast-forwards cleanly.
- If **both** upstream and your consumer repo edited the same file, `graft` fetches the exact common ancestor commit and runs a real `git merge-file` 3-way merge.
- On conflicting lines, standard `<<<<<<< / ======= / >>>>>>>` markers are written and `graft pull` exits with code `2`.

## 4. Push Local Bugfixes Back Upstream as a PR

Fixed a bug in `src/vendor/ui-kit/Composer.tsx` while debugging your consumer app? Send it back upstream in one command — **even without a local checkout of the upstream repo**:

```bash
graft push ui-kit \
  --branch graft/fix-composer \
  --commit "fix(ui): smooth keyboard handling" \
  --remote
```

`graft` creates an ephemeral isolated Git worktree, strips `@graft-source` headers cleanly, commits **only** your touched files, pushes `graft/fix-composer` to `origin`, and prints the ready-to-click Pull Request / Merge Request URL.

## 5. Optional: Instant `<50ms` Local Live Mirror

If you *also* have the upstream repo checked out locally on your laptop, link it once per machine (stored privately in `~/.config/graft/links.json`, never in `graft.json`):

```bash
graft link acme/design-system ~/code/design-system
graft watch
```

Every `Cmd+S` in `~/code/design-system` writes real atomic files into your consumer repo in `<50ms` — zero symlinks, so Metro / Expo, Next.js, Vite, Xcode, and Docker never break.

## 6. Enforce Clean Sync in CI

```bash
graft check --json
graft doctor --json
```

Or automate bidirectional PRs (pull + 3-way merge + test gate + idempotent upstream PR branch) in one command:

```bash
graft reconcile --remote --verify "pnpm test" --json
```

## Next Steps

- [How It Works](/docs/guides/how-it-works) — canonical hashing, bare blobless cache, 3-way merge, and worktree isolation.
- [Multi-Forge Support](/docs/guides/multi-forge) — GitHub, GitLab subgroups, Bitbucket, Codeberg, Gitea/Forgejo, Azure DevOps, AWS CodeCommit, SourceHut & corporate proxies.
- [CLI Reference](/docs/reference/cli) — every command, flag, `--json` contract, and exit code.
