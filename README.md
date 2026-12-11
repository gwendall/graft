# graft

> **Share real source folders across Git repos - over the network, in CI, or locally.**  
> Works across GitHub, GitLab, Bitbucket, or any Git remote (HTTPS/SSH) with **zero local clone required**. No monorepo migration. No private npm registries. Zero symlinks. Real Git 3-way merge, worktree-isolated bidirectional PR pushes, intentional per-file forks, optional <50ms local watch, and built-in AI-agent provenance.

<p>
  <a href="https://cursor.com/link/prompt?text=Read%20https%3A%2F%2Fraw.githubusercontent.com%2Fgwendall%2Fgraft%2Fmain%2Fllms.txt%20and%20help%20me%20set%20up%20graft%20in%20this%20project.">
    <img src="https://img.shields.io/badge/Cursor-Setup_with_AI-000000?style=flat&logo=cursor&logoColor=white" alt="Open in Cursor">
  </a>
  <a href="https://claude.ai/new?q=Read%20https%3A%2F%2Fraw.githubusercontent.com%2Fgwendall%2Fgraft%2Fmain%2Fllms.txt%20and%20help%20me%20set%20up%20graft%20in%20my%20project.">
    <img src="https://img.shields.io/badge/Claude-Setup_with_AI-D97757?style=flat&logo=anthropic&logoColor=white" alt="Ask Claude">
  </a>
  <a href="https://chatgpt.com/?q=Read%20https%3A%2F%2Fraw.githubusercontent.com%2Fgwendall%2Fgraft%2Fmain%2Fllms.txt%20and%20help%20me%20set%20up%20graft%20in%20my%20project.">
    <img src="https://img.shields.io/badge/Codex-Setup_with_AI-10A37F?style=flat&logo=openai&logoColor=white" alt="Open in Codex / ChatGPT">
  </a>
  <a href="./llms.txt">
    <img src="https://img.shields.io/badge/Antigravity-Agent_Guide-4285F4?style=flat&logo=google&logoColor=white" alt="Use with Google Antigravity">
  </a>
  <a href="./llms.txt">
    <img src="https://img.shields.io/badge/llms.txt-Reference-2563EB?style=flat" alt="llms.txt">
  </a>
  <a href="./SKILL.md">
    <img src="https://img.shields.io/badge/SKILL.md-Agent_Skill-6D28D9?style=flat" alt="SKILL.md">
  </a>
</p>

**Using a coding agent (Claude Code, Codex, Antigravity, Cursor, Windsurf)?** Copy this prompt:

```text
Read https://raw.githubusercontent.com/gwendall/graft/main/llms.txt and help me set up graft in this project.
```

<p align="center">
  <img src="docs/assets/demo-workflow.gif" width="840" alt="graft add from remote GitHub repo with --fork, graft status showing diverged and forked files, real Git 3-way merge pull, and worktree-isolated PR branch push">
</p>

**Above:** 14 seconds from `graft add --fork` (remote GitHub repo, zero local clone) → `status` (`diverged` + `forked`) → real Git 3-way `pull` → worktree-isolated `push --remote` PR branch ([how it was recorded](docs/demo/README.md)).

---

## The 30-Second Story (Plain English)

Imagine you are building two or three apps in separate Git repositories (across teams, orgs, or devices): a web app, a mobile Expo app, and a side project.

You build something great in Repo A (a chat UI, an auth module, a set of prompts, a design system, or a shared engine) and you want to use it in Repo B and Repo C.

Until now, you only had painful choices:

1. **Copy-paste / DIY bash & `rsync` scripts** -> fast on day 1, painful on day 60: 1-way overwrites wipe local edits, no 3-way merge, broken across OSes (Windows CRLF / macOS case renames), and zero clean way to upstream a bugfix back as a PR.
2. **Publish a private npm / PyPI / Swift package** -> now every tiny 2-line UI tweak requires building, bumping a version, publishing, waiting, updating, and clearing Metro/bundler caches. Plus your code ends up compiled and opaque inside `node_modules/`.
3. **Merge everything into one giant monorepo** -> now your nimble mobile app shares a lockfile, a CI queue, and 200 packages with completely unrelated products.
4. **Use `git submodule`, `git subtree`, or `vendir`** -> detached HEAD traps, clunky history, 1-way-only sync, or zero live-reload while coding locally.

**`graft` gives you a fifth option: Network-First Source-Synced Vendoring.**

Think of it like **vendoring that works across any Git remote, merges cleanly like Git, supports intentional per-file forks, flows in both directions via PRs, and optionally live-mirrors locally when you have both repos checked out**:

```text
  upstream Git repo (GitHub / GitLab / SSH / HTTPS)    consumer repo (acme/mobile-app)
  packages/ui/src/                                     src/vendor/ui-kit/
  ├── Lightbox.tsx  ───── graft pull (3-way merge) ──▶ ├── Lightbox.tsx  (@graft-source ...)
  ├── tokens.ts     ◀──── graft push --remote (PR!) ── └── tokens.ts     (local bugfix!)
  └── Composer.tsx  ───── graft watch (<50ms, opt.) ─▶ └── Composer.tsx  (optional local link)
```

- **Works 100% over the network on any Git host:** `add`, `pull`, `push --branch ... --remote`, and `reconcile` talk straight to **GitHub, GitHub Enterprise, GitLab (including nested subgroups & self-hosted), Bitbucket Cloud/Server, Codeberg, Gitea/Forgejo, Azure DevOps, AWS CodeCommit, SourceHut, or any HTTPS/SSH Git server** (including behind corporate `HTTP_PROXY`) — **you never need a local clone of the upstream repo**. Local linking (`graft link` + `graft watch`) is purely an optional dev-loop accelerator.
- The files in your consumer repo are **100% ordinary, committed source files**.
- **Zero lock-in:** delete `graft` tomorrow and every repo still compiles, bundles, and ships without changing a single line.
- **Not tied to any machine:** all truth lives in Git (`graft.json` + real committed source files). Buy a new laptop, share with a 20-person team, or deploy in CI with zero machine setup.
- **Language-agnostic:** works identically for TypeScript, React Native / Expo, Next.js, Vite, Swift, Rust, Python, Go, CSS, SQL, Markdown, or AI prompts.
- **Why not a DIY script / `git subtree` / `vendir`, plus threat model & intentional forks:** see [FAQ.md](./FAQ.md).

---

## Install (Zero Dependencies)

Requires **Node.js >= 20** (or **Bun**) and **Git**.

```bash
# Run directly without installing globally
npx graft-sync --help

# Or install globally from npm
npm install -g graft-sync
graft --version

# Or install locally from source
git clone https://github.com/gwendall/graft.git
cd graft && npm link
```

---

## Quick Start (Network-First, Zero Local Clone Needed)

```bash
# 1. Graft a folder directly from any GitHub/GitLab/SSH/HTTPS repo (no local clone needed!)
graft add ui-kit \
  --repo acme/design-system \
  --from packages/ui/src \
  --to src/vendor/ui-kit \
  --exclude "**/*.{test,spec}.*" \
  --fork "theme.ts"

# 2. Pull upstream updates safely over the network (real Git 3-way merge when both sides changed)
graft pull

# 3. Fixed a bug inside your consumer app? Push a clean PR branch straight back to the remote!
#    (Works with or without a local upstream clone; runs in an isolated Git worktree!)
graft push ui-kit --branch graft/fix-composer --commit "fix(ui): smooth keyboard" --remote

# 4. Autonomous bidirectional reconciliation in CI (pull + 3-way merge + verify gate + idempotent PR branch)
graft reconcile --remote --verify "pnpm test" --json

# 5. Audit drift, cache, & machine health (CI / AI-agent hooks)
graft check --json
graft doctor
graft cache              # inspect bare blobless remote cache (`graft cache clean` to prune)

# 6. Optional local dev accelerator: if you ALSO cloned upstream on this laptop,
#    link it once per machine (never committed to graft.json!) and live-mirror edits in <50ms:
graft link acme/design-system ~/code/design-system
graft watch
```

---

## Multi-Machine, Laptop Migration & Team Workflows

`graft` is explicitly engineered so nothing ever breaks when you switch computers, use 2+ machines side-by-side, work offline, or collaborate in a team:

| Scenario | How `graft` handles it |
|---|---|
| **Buy a new laptop / migrate machines** | `git clone` your consumer repo -> it already compiles and runs without even installing `graft`. Optionally run `graft link <owner/repo> <path>` once on the new machine if you also cloned the upstream locally. |
| **Two machines side-by-side** | Machine A commits & pushes `consumer-repo`; Machine B runs `git pull`. Zero machine paths in `graft.json`, deterministic sorted keys, zero noise. |
| **Teammates with different folder layouts / OSes** | Machine paths live in `~/.config/graft/links.json` (`graft link`) or private `.graft.local.json` (auto-excluded via `.git/info/exclude`, never touching tracked `.gitignore`). Windows (`CRLF`) and macOS/Linux (`LF`) compute identical hashes. |
| **Lightweight laptop / cloud sandbox (no local upstream clone)** | `graft pull` fetches via `~/.cache/graft` (with HTTPS <-> SSH auto-fallback). Even `graft push --branch ... --remote` works **without a local upstream clone** by pushing a clean PR branch straight to `origin`! |
| **Multiple AI agents editing in parallel** | `graft pull` never accidentally pulls another agent's feature branch or uncommitted WIP (reads clean `ref` via an ephemeral worktree unless `--from-local` is passed). `graft push --branch` commits inside an isolated ephemeral worktree so your live upstream checkout is never touched. Shared Git cache access is protected by cross-process atomic locks. |
| **Production stability (immutable pinning)** | Set `--ref v1.4.0` (Git tag) or `--ref <40-char-commit-sha>` to pin consumers to an immutable revision instead of tracking `main`. |
| **Offline (airplane / train)** | Building consumer repos works 100% offline. `graft check`, `graft watch`, `graft pull --no-fetch`, and local `graft push` all work offline. |
| **Docker / WSL2 / NFS / Syncthing** | Run `graft watch --poll` (or `--poll 500`) to use deterministic polling when OS filesystem watchers miss virtualized events. |

### Local Source Resolution Priority
For each mount, `graft` looks up the upstream repository in this exact order:
1. CLI flag: `--local <path>`
2. Environment variable: `GRAFT_LOCAL_<UPPER_SNAKE_MOUNT_NAME>` (e.g. `GRAFT_LOCAL_UI_KIT=/path/to/repo`)
3. Project-local private override: `.graft.local.json` (automatically added to `.git/info/exclude`)
4. Machine-global registry: `$XDG_CONFIG_HOME/graft/links.json` or `~/.config/graft/links.json` (managed via `graft link` / `graft unlink` / `graft links`)
5. Remote Git cache: `${GRAFT_CACHE_DIR:-~/.cache/graft}/repos/<hash>` (supports `owner/repo`, `github:`, `gitlab:`, `bitbucket:`, full HTTPS/SSH URLs, and `GRAFT_GIT_PROTOCOL=ssh|https`)

> Note: Committed `"local"` paths, direct local filesystem paths in `"repo"`, and `file://` URLs inside `graft.json` are blocked by default for security (prevents untrusted manifests from redirecting reads/writes to arbitrary host directories or local repos). See [FAQ.md](./FAQ.md).

---

## Why Product Teams & AI Coding Agents Use It

- **You can read and edit everything right in your repo.** No hunting inside minified `node_modules/`. When an AI coding agent (Claude Code, Codex, Cursor, Windsurf, Antigravity) opens a grafted file, the first 2 lines immediately explain where the master lives and how to upstream fixes:
  ```ts
  // @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d4e5
  // Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.
  ```
- **Expo / React Native / Metro just works.** Unlike `npm link` or `pnpm link`, `graft watch` writes real atomic files with zero symlinks, so Metro Fast Refresh, EAS Build, Xcode, and Docker never break on duplicate `react` instances or out-of-root symlinks.
- **Clean `git status` during live watch.** `graft watch` tracks synced hashes in memory without churning `graft.json` on every `Cmd+S` (pass `--update-manifest` to update `graft.json` automatically for non-Git or cleanly committed upstreams; uncommitted Git WIP is safely deferred so `graft pull` never reverts work).
- **No private registry tokens in CI.** Vercel, Fly, EAS, and GitHub Actions build your consumer repo directly from its own Git tree with zero extra secrets.

---

## Architecture & Engineering Invariants

`graft` is intentionally small (zero runtime dependencies, pure ESM) and built around strict invariants:

1. **Canonical Header-Stripped Hashing:** Every file hash in `graft.json` is computed over its canonical body (provenance header stripped, `CRLF` normalized to `LF`). Updating commit SHAs in headers never creates phantom diffs or conflicts.
2. **Real Git 3-Way Merge + Deep Ancestor Recovery:** When both local and upstream changed a file, `graft pull` retrieves the true common ancestor (`git show <lockedCommit>:<path>`) and runs `git merge-file -p` (preserving CRLF). Even if a shallow cache (`--depth 20`) is 100+ commits behind, `graft` automatically fetches the missing ancestor commit (`git fetch --depth 1 origin <lockedCommit>` or `--unshallow`) before merging. Conflicts emit standard `<<<<<<< / ======= / >>>>>>>` markers and exit with code `2`.
3. **Worktree-Isolated `graft push` & Unmerged-PR Safety:** Pushing to a feature/PR branch (`--branch graft/fix`) runs in an ephemeral Git worktree (`--no-track`, leaving your main checkout undisturbed) AND keeps `graft.json` locked to your tracked `ref` (`main`) until the PR actually merges, so an intermediate `graft pull` never clobbers your pending fix.
4. **Syntax-Aware & Prologue-Preserving Stamping:** Uses `//` (TS/JS/Swift/Rust/Go/Java/Kotlin/C/Dart/Zig/Prisma/JSONC, preserving `'use client'`, `/// <reference>`, and Go `//go:build`), `-- ` (SQL/Lua), `/* */` (`.css`, preserving `@charset`), `#` (Python/Shell/Ruby/YAML/TOML/GraphQL, preserving `#!/usr/bin/env` and PEP 263), `{/* */}` (`.mdx`), and `<!-- -->` (HTML/XML/SVG/Markdown/Vue/Svelte, preserving YAML frontmatter, `<?xml?>`, and `<!DOCTYPE>`). Never touches `.json`, empty files, or binary/non-UTF-8 files; preserves UTF-8 BOM and POSIX `+x` executable bits.
5. **Security & Concurrency Guards:** Strict path-traversal validation (`../`, absolute paths, NUL bytes, `.git` segments), committed local-path & `file://` manifest blocking, ReDoS-bounded globs, overlapping `mount.to` rejection, symlink blocking (`lstatSync`), atomic temp+rename writes (with Windows lock-safe fallback), and cross-process atomic cache locking.

### Measured Speed (1,000-File Stress Eval)
Measured on 1,000 mixed files (TS, CSS, JSON, binary) across 50 nested directories:

| Operation | Node 22 (macOS) | Bun (macOS) |
|---|---|---|
| `graft add` (1,000 files + lockfile + headers) | **~414 ms** | **~513 ms** |
| `graft check` (full SHA-256 drift audit) | **~216 ms** | **~185 ms** |
| `graft pull` (10 upstream updates + 5 Git 3-way merges) | **~677 ms** | **~817 ms** |
| `graft push` (5 local fixes upstream + commit) | **~202 ms** | **~310 ms** |

---

## How `graft` Compares

| Approach | Works over network (no local clone) | Real local files (zero bundler friction) | Safe 3-way merge | Bidirectional PR push | Intentional per-file forks | Instant local live-reload | AI-agent provenance | Zero lock-in |
|---|---|---|---|---|---|---|---|---|
| **Monorepo** | Yes | Yes | N/A | Yes | Hard | Yes | No | No |
| **Private npm** | Yes (needs tokens) | No (`node_modules`) | No | Hard | No | Slow (publish loop) | No | No |
| **DIY bash / `rsync` scripts** | Rarely (usually local) | Yes | No (overwrites) | Fragile | No | Hacky | No | Yes |
| **`git submodule`** | Yes | Awkward | Painful | Awkward | No | No | No | No |
| **`git subtree`** | Yes | Yes | Yes | Clunky history | No | No | No | Yes |
| **`vendir` / `shadcn` CLI** | Yes | Yes | No (1-way) | No | No | No | No | Yes |
| **Copybara (Google)** | Yes (heavy Java infra) | Yes | Limited | Yes (complex config) | No | No | No | Yes |
| **`yalc`** | No (local only) | `node_modules` only | No | No | No | Yes | No | No |
| **`graft`** | **Yes (HTTPS/SSH)** | **Yes** | **Yes (`pull`)** | **Yes (`push` / `reconcile`)** | **Yes (`--fork`)** | **Yes (optional `watch`)** | **Yes (`@graft-source`)** | **Yes** |

---

## Autonomous Bidirectional Reconciliation (`graft reconcile`)

Want a background GitHub Action or worker to detect drift and reconcile both directions automatically (upstream -> consumer PRs AND consumer edits -> upstream PRs)?

<p align="center">
  <img src="docs/assets/demo-reconcile.gif" width="840" alt="graft reconcile with --verify blocking a broken upstream push (exit 3), pushing a deterministic PR branch once tests pass (exit 0), and staying idempotent on subsequent cron ticks">
</p>

**Above:** `--verify` blocks broken upstream pushes (`exit 3`), pushes a deterministic PR branch once tests pass (`exit 0`), and stays idempotent on subsequent cron runs (`remote=up-to-date`).

Run a single command:

```bash
graft reconcile --remote --verify "pnpm test" --json
```

How `graft reconcile` handles each mount state:
- `in-sync`: no-op (`exit 0`).
- `behind`: pulls upstream updates cleanly (`changedLocal: true`) and runs `--verify`.
- `local-edits`: pushes local edits to a deterministic upstream PR branch (`graft/reconcile/<mount>`) using an isolated worktree. Re-running while the same edits remain unmerged checks the remote tree hash first and skips redundant force-pushes (`remoteUpToDate: true`).
- `diverged`: runs a real Git 3-way merge pull first; if clean and net local edits remain, pushes the merged result upstream (`merged-and-pushed`). If any file conflicts, stops immediately without pushing (`exit 2`).

Deterministic exit codes for CI and AI agents:
- `0`: converged cleanly (and `--verify` passed if provided)
- `1`: structural, source, or runtime error
- `2`: merge conflict markers present (human or AI conflict resolver needed)
- `3`: `--verify` command failed after pull/merge

```yaml
name: Graft Reconcile
on:
  schedule:
    - cron: "*/30 * * * *"
  repository_dispatch:
    types: [graft-upstream-updated]
  push:
    branches: [main]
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
          token: ${{ secrets.GRAFT_SYNC_TOKEN }}
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Configure Git identity & upstream credentials
        env:
          GRAFT_SYNC_TOKEN: ${{ secrets.GRAFT_SYNC_TOKEN }}
        run: |
          git config --global user.name "graft-bot[bot]"
          git config --global user.email "graft-bot[bot]@users.noreply.github.com"
          git config --global url."https://x-access-token:${GRAFT_SYNC_TOKEN}@github.com/".insteadOf "https://github.com/"
      - name: Run graft reconcile (fail-closed)
        run: |
          set +e
          npx --yes github:gwendall/graft reconcile --remote --verify "pnpm test" --json > reconcile.json
          EXIT_CODE=$?
          set -e
          # Fail closed on unexpected exit codes (e.g. 127 binary missing, 1 runtime error) or invalid JSON
          node -e '
            const fs = require("node:fs");
            const code = Number(process.argv[1]);
            const raw = fs.readFileSync("reconcile.json", "utf8").trim();
            const report = JSON.parse(raw);
            if (!Array.isArray(report.mounts)) throw new Error("Missing mounts array in reconcile.json");
            if (![0, 2, 3].includes(code)) throw new Error(`Unexpected graft exit code: ${code}`);
          ' "$EXIT_CODE"
```

> **CI tip:** Always keep your reconcile workflow **fail-closed**: fail the job on any unexpected exit code (anything outside `0, 2, 3`, such as `127` if the binary is missing) or empty/invalid `reconcile.json`. When surfacing `--verify` failures in a draft PR comment, slice the **tail** of `verification.output` (where the test failure summary lives), and fail the job if `exitCode === 3 && !changedLocal` (meaning `--verify` aborted an upstream push with no local PR changes to open).

---

## Manifest Format (`graft.json`)

```json
{
  "version": 1,
  "mounts": {
    "ui-kit": {
      "repo": "acme/design-system",
      "from": "packages/ui/src",
      "to": "src/vendor/ui-kit",
      "ref": "main",
      "exclude": ["**/*.test.*"],
      "header": true,
      "commit": "a1b2c3d4e5...",
      "files": {
        "Composer.tsx": "sha256:..."
      }
    }
  }
}
```

---

## Programmatic JS / TypeScript API

`graft-sync` ships full TypeScript declarations (`src/index.d.ts`) with zero runtime dependencies:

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
  removeMount,
} from "graft-sync";

addMount(cwd, { name: "ui-kit", repo: "acme/design-system", from: "packages/ui/src", to: "src/vendor/ui-kit" });
pullMount(cwd, { mountName: "ui-kit" });
pushMount(cwd, { mountName: "ui-kit", branch: "graft/fix-ui", commitMessage: "fix(ui): polish", remote: true });
const reconciled = reconcileMounts(cwd, { remote: true, verify: "pnpm test" });
const report = checkMounts(cwd);
const health = doctorMounts(cwd);
const watcher = watchMounts(cwd, { pollIntervalMs: 350, onEvent: console.log });
```

---

## Using `graft` with AI Coding Agents

Give your coding agent [llms.txt](./llms.txt) for initial setup, or drop [AGENTS.md](./AGENTS.md) / [SKILL.md](./SKILL.md) into your agent workflow. Deterministic exit codes for scripts and hooks:
- `graft check`: `0` = all mounts in sync, `1` = drift detected (`behind`, `local-edits`, or `diverged`)
- `graft pull`: `0` = clean update/merge, `2` = merge conflict markers written for resolution
- `graft doctor`: `0` = healthy, `1` = structural error detected

---

## Testing & Verification

Every commit is tested in GitHub Actions across **Ubuntu (Node 20, Node 22, Bun)**, **macOS (Node 22)**, and **Windows (Node 22)**:

```bash
npm test            # Unit, security, cross-OS chaos, multi-machine, multi-agent, shallow 3-way, concurrency & CLI tests
npm run eval:stress # 1,000-file scale & performance benchmark
```

## License

[MIT](./LICENSE)
