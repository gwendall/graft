# Team Workflows, Intentional Forks & AI Agents

`graft` is built to stay invisible during normal day-to-day coding and rock-solid when multiple laptops, CI runners, and AI coding agents work on the same codebase in parallel.

## Multi-Machine & Team Portability

All team truth lives in Git (`graft.json` + ordinary committed source files). Personal checkout paths **never** enter `graft.json`.

### Source Resolution Priority

For each mount, `graft` resolves the upstream repository in this deterministic order:

1. Explicit CLI flag: `--local <path>`
2. Environment variable: `GRAFT_LOCAL_<UPPER_SNAKE_MOUNT_NAME>` (e.g. `GRAFT_LOCAL_UI_KIT=/path/to/repo`)
3. Project-local private override: `.graft.local.json` (auto-excluded via `.git/info/exclude`, never touches `.gitignore`)
4. Machine-global link registry: `~/.config/graft/links.json` (managed via `graft link` / `graft unlink` / `graft links`)
5. Bare blobless remote Git cache: `~/.cache/graft/repos/<hash>`

```bash
# Link once on your laptop: works across every consumer repo that mounts this upstream!
graft link acme/design-system ~/code/design-system
graft links
```

## Intentional Consumer Forks (`--fork` & `--mode pull`)

Real apps often need permanent product-specific customization on a few files (like `theme.ts` or `brand.css`) while still pulling bugfixes from upstream on every other line.

```bash
graft add ui-kit \
  --repo acme/design-system \
  --from packages/ui/src \
  --to src/vendor/ui-kit \
  --fork "theme.ts" \
  --fork "tokens/*.css"
```

What `--fork` gives you:

- **`graft check` stays green** (`exit 0`) even though `theme.ts` differs from upstream.
- **`graft pull` still runs a real 3-way merge** on `theme.ts`, keeping your brand values intact while applying upstream improvements on other lines.
- **`graft push` and `graft reconcile` skip forked files** so your consumer brand overrides never accidentally leak into the shared library.

Need a strictly read-only mount? Pass `--mode pull` so `graft push` refuses to push unless `--force` is passed.

## Immutable Pinning for Production Stability

Pin a mount to a Git tag or an exact 40-character commit SHA instead of tracking `main`:

```bash
graft add auth-core --repo acme/auth --from src --to vendor/auth --ref v2.3.1
```

## Autonomous Bidirectional CI (`graft reconcile`)

Run one command on a schedule or `repository_dispatch` trigger to pull upstream updates, 3-way merge, run your test suite, and push clean consumer fixes back upstream as deterministic PR branches:

```bash
graft reconcile --remote --verify "pnpm test" --json
```

How `graft reconcile` handles each state:

| Mount State | Action |
|---|---|
| `in-sync` | No-op (`exit 0`) |
| `behind` | Pulls upstream cleanly (`changedLocal: true`) and runs `--verify` |
| `local-edits` | Runs `--verify` first, then pushes to `graft/reconcile/<mount>` via isolated worktree (idempotent: skips redundant force-push when remote tree matches) |
| `diverged` | Runs real Git 3-way merge pull first; if clean and net local edits remain, verifies and pushes upstream. On conflict, stops immediately without pushing (`exit 2`) |

### Ready-to-Use Reusable GitHub Action (`gwendall/graft`)

Drop this 15-line workflow into any consumer repository. It runs a **fast drift pre-check** first (skipping `install-command` and `--verify` in under 5 seconds when all mounts are `in-sync`), stages **strictly `graft.json` and changed mount paths** (never leaking build artifacts like `tsconfig.tsbuildinfo`), and generates rich PR descriptions with **upstream changelogs, public export diffs, and `peerDependencies` / `nativeRebuild` alerts**:

```yaml
name: Graft Reconcile
on:
  repository_dispatch:
    types: [graft-upstream-updated]
  push:
    branches: [main]
    paths: ["graft.json", "src/vendor/**"]
  schedule:
    - cron: "0 */6 * * *"
  workflow_dispatch:

jobs:
  reconcile:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          token: ${{ secrets.GRAFT_SYNC_TOKEN }}
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - uses: gwendall/graft@v0 # floating major tag (or pin @v0.8.0)
        with:
          token: ${{ secrets.GRAFT_SYNC_TOKEN }}
          install-command: pnpm install --frozen-lockfile
          verify: pnpm typecheck && pnpm test
          branch-prefix: graft/reconcile/my-app
          auto-merge: true
```

> Clean consumer sync PRs only auto-merge when `verify` passes, there are zero conflicts, zero missing `peerDependencies`, and `nativeRebuild` is not set in `graft.source.json`.

## Working with AI Coding Agents

When Claude Code, Codex, Cursor, Windsurf, or Antigravity opens a grafted file, the first two lines immediately tell it where the upstream master lives:

```ts
// @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d4e5
// Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.
```

Best practices for multi-agent teams:

1. Drop `AGENTS.md` rules into your consumer repo so agents always run `graft status --json` first and push consumer bugfixes via `graft push --branch ... --remote`.
2. **WIP isolation**: `graft pull` reads the clean tracked Git `ref` (never another agent's dirty working tree or feature branch) unless `--from-local` is explicitly passed.
3. **Deterministic machine-readable JSON**: every inspection and sync command supports `--json` and strict exit codes (`0`, `1`, `2`, `3`).
4. Point any agent at `/llms.txt` or `/skill.md` for instant zero-prompt onboarding.
