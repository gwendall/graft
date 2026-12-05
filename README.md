# graft

> **Share real source folders across Git repos.**  
> No monorepo migration. No private npm registries. Zero symlinks. Instant local watch, real Git 3-way merge, bidirectional upstream push, and built-in AI-agent provenance.

---

## The 30-Second Story (Plain English)

Imagine you are building two or three apps in separate folders: a web app, a mobile Expo app, and a side project.

You build something great in Repo A (a chat UI, an auth module, a set of prompts, a design system, or a shared engine) and you want to use it in Repo B and Repo C.

Until now, you only had painful choices:

1. **Copy-paste it manually** -> fast on day 1, instant drift nightmare on day 7. When you fix a bug in Repo B, you forget to copy it back to Repo A and Repo C.
2. **Publish a private npm / PyPI / Swift package** -> now every tiny 2-line UI tweak requires building, bumping a version, publishing, waiting, updating, and clearing Metro/bundler caches. Plus your code ends up compiled and opaque inside `node_modules/`.
3. **Merge everything into one giant monorepo** -> now your nimble mobile app shares a lockfile, a CI queue, and 200 packages with completely unrelated products.
4. **Use `git submodule` or `git subtree`** -> detached HEAD traps, broken CI clones, clunky history, and zero live-reload while coding locally.

**`graft` gives you a fifth option: Source-Synced Vendoring.**

Think of it like **copy-paste that remembers where it came from, stays alive while you code, merges cleanly like Git, and flows in both directions**:

```text
  upstream repo (acme/design-system)           consumer repo (acme/mobile-app)
  packages/ui/src/                             src/vendor/ui-kit/
  ├── Composer.tsx  ───── graft watch (<50ms) ──▶ ├── Composer.tsx  (@graft-source ...)
  ├── Lightbox.tsx  ───── graft pull (3-way)  ──▶ ├── Lightbox.tsx  (@graft-source ...)
  └── tokens.ts     ◀──── graft push (clean!) ─── └── tokens.ts     (local bugfix!)
```

- The files in your consumer repo are **100% ordinary, committed source files**.
- **Zero lock-in:** delete `graft` tomorrow and every repo still compiles, bundles, and ships without changing a single line.
- **Language-agnostic:** works identically for TypeScript, React Native / Expo, Next.js, Vite, Swift, Rust, Python, Go, CSS, SQL, Markdown, or AI prompts.

---

## Quick Start (5 Commands, Nothing Else)

Requires **Node.js >= 20** (or **Bun**) and **Git**. Zero runtime dependencies.

```bash
# 1. Graft a shared folder from an upstream repo into your current repo
graft add ui-kit \
  --repo acme/design-system \
  --local ../design-system \
  --from packages/ui/src \
  --to src/vendor/ui-kit \
  --exclude "**/*.test.*"

# 2. Live-mirror upstream edits in < 50ms while you code locally (zero symlinks!)
graft watch

# 3. Pull upstream updates safely (real Git 3-way merge when both sides changed)
graft pull

# 4. Fixed a bug inside your consumer app? Push the clean fix right back upstream!
graft push ui-kit --branch graft/fix-composer --commit "fix(ui): smooth keyboard transition"

# 5. Check drift in CI or AI-agent hooks (exit 0 = in-sync, exit 1 = drift)
graft check --json
```

---

## Why Builders, Vibe-Coders, and AI Agents Love It

- **You can read and edit everything right in your repo.** No hunting inside minified `node_modules/`. If an AI coding agent (Claude Code, Codex, Cursor, Windsurf, Antigravity) opens a grafted file in your app, the first 2 lines immediately tell it where the master lives and how to upstream fixes:
  ```ts
  // @graft-source acme/design-system:packages/ui/src/Composer.tsx@a1b2c3d4e5
  // Synced by graft. Edit upstream or run `graft push` to send local fixes upstream.
  ```
- **Expo / React Native / Metro just works.** Unlike `npm link` or `pnpm link`, `graft watch` writes real atomic files with zero symlinks, so Metro Fast Refresh, EAS Build, Xcode, and Docker never break on duplicate `react` instances or out-of-root symlinks.
- **No private registry tokens in CI.** Vercel, Fly, EAS, and GitHub Actions build your consumer repo directly from its own Git tree with zero extra secrets.
- **Fixes never get trapped in one app.** Found a bug while testing on your phone in Repo B? Fix it right there, test it live, then run `graft push --branch graft/fix-bug` to send the exact clean fix (with provenance headers stripped automatically) back to Repo A.

---

## Why Senior Engineers Respect the Architecture

`graft` is intentionally tiny (~600 lines of zero-dependency ESM) and engineered around five strict invariants:

### 1. Canonical Header-Stripped Hashing (Zero Provenance Noise)
Every file's hash in `graft.json` is computed over its **canonical body** (provenance header stripped, `CRLF` normalized to `LF`).
- Updating the upstream commit SHA in `@graft-source` **never** creates phantom diffs or merge conflicts.
- Windows (`CRLF`) and macOS/Linux (`LF`) checkouts compute the exact same hash (`in-sync`).
- `graft push` strips provenance headers automatically before writing back to the upstream repo so master stays spotless.

### 2. Real Git 3-Way Merging (`git merge-file`)
When `graft pull` sees that **both** upstream and local changed a file since the locked commit in `graft.json`, it fetches the true common ancestor (`git show <lockedCommit>:<path>`) and runs `git merge-file -p`:
- Non-overlapping edits merge automatically with zero friction.
- True same-line conflicts write standard `<<<<<<< / ======= / >>>>>>>` markers and exit with code `2` so nothing is ever silently clobbered.
- Files deleted upstream are only removed locally if untouched; locally modified files are preserved and reported in `keptLocal`.

### 3. Syntax-Aware & Prologue-Preserving Stamping
`graft` chooses the right comment syntax per file extension and never corrupts strict file prologues:
- `//` for TS, JS, Swift, Rust, Go, Java, Kotlin, C/C++, SCSS, Dart, Zig
- `/* ... */` for plain `.css` (preserving `@charset` on line 1)
- `#` for Python, Shell, Ruby, YAML, TOML (preserving `#!/usr/bin/env ...` shebangs on line 1)
- `<!-- ... -->` for HTML, XML, SVG, Markdown (preserving `<?xml ...?>` and `<!DOCTYPE ...>` on line 1)
- **Untouched:** `.json`, 0-byte sentinel files, and binary files (PNG, WASM, fonts, etc.)
- **Preserved:** UTF-8 BOM and POSIX executable bits (`+x`).

### 4. Security & Filesystem Safety
- Strict path-traversal validation (`assertSafeSubpath`) rejects `../`, absolute paths, and NUL bytes in both `from` and `to`.
- Symlinks inside source trees are skipped safely (no infinite loops, no dangling-symlink crashes, no escaping repo root).
- Atomic temp-file + rename writes (with Windows lock-safe fallback) prevent half-written files during hot-reload.

### 5. Measured Speed (1,000-File Stress Eval)
Measured on 1,000 mixed files (TS, CSS, JSON, binary) across 50 nested directories:

| Operation | Node 22 (macOS) | Bun (macOS) |
|---|---|---|
| `graft add` (1,000 files + lockfile + headers) | **239 ms** | **212 ms** |
| `graft check` (full SHA-256 drift audit) | **79 ms** | **56 ms** |
| `graft pull` (10 upstream updates + 5 Git 3-way merges) | **397 ms** | **293 ms** |
| `graft push` (5 local fixes upstream + commit) | **153 ms** | **119 ms** |

---

## How `graft` Compares

| Approach | Real local files (zero bundler friction) | Instant local live-reload | Safe 3-way merge | Bidirectional fixes | AI-agent provenance | Zero lock-in |
|---|---|---|---|---|---|---|
| **Monorepo** | Yes | Yes | N/A | Yes | No | No |
| **Private npm** | No (`node_modules`) | Slow (publish loop) | No | Hard | No | No |
| **`git submodule`** | Awkward | No | Painful | Awkward | No | No |
| **`git subtree`** | Yes | No | Yes | Clunky | No | Yes |
| **`yalc`** | `node_modules` only | Yes | No | No | No | No |
| **`shadcn` CLI** | Yes | No | No | No | No | Yes |
| **`graft`** | **Yes** | **Yes (`watch`)** | **Yes (`pull`)** | **Yes (`push`)** | **Yes (`@graft-source`)** | **Yes** |

---

## Manifest Format (`graft.json`)

```json
{
  "version": 1,
  "mounts": {
    "ui-kit": {
      "repo": "acme/design-system",
      "local": "../design-system",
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

- If `local` exists on disk, `graft` reads directly from your local sibling checkout (instant offline speed).
- If `local` does not exist (CI or another teammate's machine), `graft` transparently clones and caches `repo` at `ref` in `~/.cache/graft/`.

---

## Using `graft` with AI Coding Agents

Drop [AGENTS.md](./AGENTS.md) or [SKILL.md](./SKILL.md) into your agent setup. Exit codes are deterministic for scripts and hooks:
- `graft check`: `0` = all mounts in sync, `1` = drift detected (`behind`, `local-edits`, or `diverged`)
- `graft pull`: `0` = clean update/merge, `2` = merge conflict markers written for human/agent resolution

---

## Testing & Verification

Every commit is tested in GitHub Actions across **Ubuntu (Node 20, Node 22, Bun)**, **macOS (Node 22)**, and **Windows (Node 22)**:

```bash
npm test            # Unit, security, cross-OS chaos, multi-consumer triangle, remote bare clone & CLI tests
npm run eval:stress # 1,000-file scale & performance benchmark
```

## License

[MIT](./LICENSE)
