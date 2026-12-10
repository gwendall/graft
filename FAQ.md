# Graft FAQ & Threat Model

This FAQ answers the hardest architectural, positioning, security, and day-2 questions teams ask before trusting `graft` in production.

---

## 0. Positioning: Network Support & "Why Not a 50-Line Script?"

### Does `graft` work across networks, teams, and CI - or only with locally hosted repos on one laptop?

**It is 100% network-first.** You never need a local clone of the upstream repository:
- `graft add`, `graft pull`, `graft push --branch ... --remote`, and `graft reconcile --remote` all talk directly to **GitHub, GitHub Enterprise, GitLab (Cloud + deep nested subgroups + self-hosted), Bitbucket Cloud & Server, Codeberg, Gitea/Forgejo, Azure DevOps (`azure:org/proj/repo`), AWS CodeCommit, SourceHut (`srht:~user/repo`), or any HTTPS/SSH Git remote** (including custom ports, reverse-proxy subpaths, and corporate `HTTP_PROXY`), with automatic HTTPS <-> SSH fallback and a process-locked bare blobless cache in `~/.cache/graft`.
- Supported shorthands: `owner/repo` (`github:`), `gitlab:group/sub/repo`, `bitbucket:team/repo`, `codeberg:org/repo`, `srht:~user/repo`, `azure:org/proj/repo`, or any full `https://`, `http://`, `ssh://`, `git://`, or SCP-style `user@host:path` URL. Embedded URL credentials are automatically stripped before writing `graft.json`, `links.json`, or `@graft-source` headers.
- `graft link` + `graft watch` are purely **optional local accelerators** when you happen to have both repos cloned side-by-side on your laptop and want <50ms live-reload without symlinks.

### Teams have built internal vendoring scripts (`rsync`, bash) or used `git subtree` / `vendir` / Copybara before. What am I missing?

The core idea (vendoring a source folder) is intentionally simple. The reason almost every internal bash/rsync script gets abandoned on day 60 is the **gnarly 20% of edge cases** `graft` handles out of the box with zero runtime dependencies:

1. **Real Git 3-way merge instead of 1-way overwrites:** `vendir`, `shadcn`, and copy scripts clobber local changes on the next pull. `graft` fetches the true common ancestor commit (even past shallow clone boundaries) and runs `git merge-file` with standard conflict markers and deterministic exit code `2`.
2. **Worktree-isolated bidirectional PR pushes (without `git subtree` history mess):** Fix a bug inside your consumer app and push a clean PR branch upstream - even without a local clone, and without touching your active branch or colliding with another developer/AI agent working in the upstream repo.
3. **Intentional per-file forks (`--fork`):** Consumer apps can permanently customize files like `theme.ts` while still receiving upstream bugfixes on other lines via 3-way merge, never pushing brand overrides upstream, and keeping `graft check` green in CI.
4. **Cross-OS & filesystem hazards already solved:** Case-only renames (`Foo.ts` -> `foo.ts` and `Components/` -> `components/`) on macOS APFS / Windows NTFS, `File <-> Dir` swaps, CRLF vs LF canonical hashing & merge preservation, UTF-8 BOM, binary/non-UTF-8 protection, and `.gitignore` secret leak prevention on both consumer and upstream sides.
5. **One manifest for both `<50ms` local dev (zero symlinks for Metro/Expo/Docker) AND gated CI reconciliation (`--verify`):** Internal tools usually solve either local dev OR CI sync - rarely both with a single portable lockfile, cross-process locking, and `@graft-source` provenance headers so AI coding agents know where the source of truth lives.

---

## 1. Security, Sabotage & Poisoning

### Can someone push or modify files outside the linked folder (for example a database schema, `.env`, or `.git/hooks`)?

**No.** `graft` enforces strict path-containment and symlink boundaries on both sides of every mount:
- `mount.from` and `mount.to` reject `..` traversal, absolute paths, Windows drive paths, NUL bytes, `.git` segments (case-insensitive), and reserved control files (`graft.json`, `.graft.local.json`).
- Every intermediate directory and leaf file is checked with `lstatSync` - symlinks pointing outside the mount are rejected and never followed or exfiltrated.
- `graft push` stages ONLY the exact paths inside `mount.from` (never sweeping unrelated files or secrets already staged in an upstream checkout).
- Both **consumer `.gitignore`** and **upstream `.gitignore`** are checked on `graft push` and `graft reconcile` so locally gitignored secrets (`.env.local`, `*.secret`) cannot leak upstream.

### Can a malicious PR tamper with `graft.json` to read or overwrite arbitrary files on a developer's machine or CI runner?

**No.**
- Committed `"local"` paths, direct local filesystem paths in `"repo"`, and `file://` URLs inside `graft.json` are **refused by default** (`Unsafe manifest "local" redirect` / `Unsafe manifest "repo" local path` / `Unsafe manifest "repo" file:// URL`). Local repo links live strictly outside Git in machine-local `~/.config/graft/links.json` (or `$XDG_CONFIG_HOME/graft/links.json`) or gitignored `.graft.local.json`.
- `mount.repo`, `mount.ref`, `mount.commit`, and `--branch` are validated against Git option injection (leading `-`, whitespace, `..`, `@{`, unsupported URL schemes).
- Mount names are validated at `graft add` time so they cannot smuggle invalid Git refs (`..`, `.lock`, prototype keys `__proto__` / `constructor`).

### Can `graft push` or `graft reconcile` force-push or break `main`?

**No.**
- `--force-push` is **hard-blocked** on `main`, `master`, the mount's tracked `ref`, and the upstream repository's detected default branch.
- `graft push --branch <name>` runs inside an **isolated ephemeral Git worktree**, never hijacking your active branch or another agent's working tree, and refuses to create a branch that collides with an existing Git tag (`refs/tags/<name>`).
- `graft push` refuses to push any file containing unresolved `<<<<<<< / ======= / >>>>>>>` conflict markers, even with `--force`.
- When running `graft reconcile --verify "<cmd>"`, verification executes **before** any upstream push. If tests or typechecks fail (`exit 3`), **zero commits are pushed upstream**.

### What if someone accidentally deletes all files inside the grafted folder and `graft reconcile` runs?

**Upstream is protected.**
- Autonomous `graft reconcile` has `allowDeletes: false` by default:
  - Partial local deletions are skipped from upstream push with a clear notice (`pass --allow-deletes to propagate deletions upstream`).
  - Deleting **all** tracked files inside `mount.to` (even leaving an empty directory) is treated as a hard error (`exit 1`) so an accidental `rm -rf src/vendor/kit/*` can never wipe upstream.
  - To intentionally propagate deletions upstream in a worker, pass `--allow-deletes` explicitly (or run `graft push` manually).

### What if upstream itself gets compromised or pushes a breaking change?

- **Pin production consumers to an immutable Git tag or 40-char commit SHA** (`--ref v1.4.0` or `--ref <sha>`). `graft reconcile` will never push stale-base PR branches from pinned mounts, and `graft pull` only advances when you explicitly bump `ref`.
- **Gate every automated sync with `--verify`** (for example `graft reconcile --verify "pnpm typecheck && pnpm test"`) and GitHub branch protection / PR review. Because `graft reconcile` opens a standard PR instead of pushing straight to `main`, your CI and reviewers see the exact source diff before anything merges.

### What is the trust boundary of `--verify "<cmd>"`?

`--verify` executes a shell command in the consumer repo (for example `pnpm test`). Pass `--verify` only from trusted CI workflow definitions or your own terminal - never construct `--verify` from untrusted PR titles, commit messages, or external user input.

---

## 2. Intentional Forks & Brand Customizations

### What if Repo B intentionally wants a slightly different version of some grafted files (brand colors, custom copy, extra hook)?

`graft` gives you **3 explicit levels of divergence**, depending on how permanent the customization is:

| Strategy | How to configure in `graft.json` | Upstream updates (`pull`) | Pushed back upstream (`push` / `reconcile`) | `graft check` in CI |
| --- | --- | --- | --- | --- |
| **1. Per-file intentional fork (Recommended)** | `"forked": ["theme.ts", "brand/**"]` (or `graft add ... --fork "theme.ts"`) | **YES** - still runs 3-way Git merge so you get upstream bugfixes on other lines while keeping your brand edits! | **NEVER** | **Green (`in-sync`, exit 0)** - reported under `localForked` |
| **2. Pull-only consumer mount** | `"mode": "pull"` (or `graft add ... --mode pull`) | **YES** - pulls & 3-way merges normally | **NEVER** (refused unless explicit `graft push --force`) | Reports `local-edits` unless files are also in `forked` |
| **3. Completely release a file from sync** | Add the file to `"exclude": ["theme.ts"]` and run `graft pull` | **NO** - upstream stops touching this file completely; your local copy stays on disk and is pruned from `graft.json` | **NEVER** | **Green (`in-sync`, exit 0)** |

**Rule of thumb:**
- Want upstream bugfixes in `theme.ts` while keeping your brand colors forever? Put `"theme.ts"` in **`forked`**.
- Never want consumer edits from this app pushed back upstream at all? Set **`"mode": "pull"`** on the mount.
- Want to completely detach a file from upstream forever? Add it to **`exclude`** and run `graft pull`.

---

## 3. Conflicts, Multi-Consumer & Edge Cases

### What happens when both upstream and a consumer edit the exact same line?

1. `graft pull` / `graft reconcile` retrieves the true common ancestor commit (even fetching missing history past shallow cache boundaries) and runs `git merge-file`.
2. Standard Git conflict markers (`<<<<<<< / ======= / >>>>>>>`) are written into the conflicting file.
3. `graft` exits with **code `2`** (distinct from `0` = clean, `1` = error, `3` = `--verify` failed) and stops without pushing upstream, so your CI workflow can open or mark a `[CONFLICT]` draft PR for human/AI resolution.
4. Once you resolve the conflict markers and commit, the next `graft check` / `graft reconcile` resumes cleanly.

### What happens on a modify/delete conflict (consumer edited a file that upstream deleted)?

`graft` **never deletes your locally modified file**. It preserves your local copy (`keptLocal`), and `graft reconcile` exits with **code `2`** (`action: "conflict"`) so you can explicitly choose whether to remove the file (`rm <file> && graft pull`) or keep/re-introduce it upstream.

### What if 2 or 3 consumer apps reconcile against the same upstream repo at the same time?

Pass a consumer-scoped `--branch-prefix` in each consumer repo's workflow so each app owns its own deterministic upstream PR branch and never collides:
```bash
graft reconcile --remote --branch-prefix "graft/reconcile/mobile-app" --verify "pnpm test" --json
```
And because `graft reconcile` compares the remote branch's Git tree hash before force-pushing, re-running on a 30-minute cron while an upstream PR is open produces **zero redundant pushes and zero CI churn** (`remoteUpToDate: true`).

---

## 4. Performance, Operations, CI Tokens & Rollback

### How does `graft` stay fast and lightweight on multi-gigabyte upstream monorepos?

Three design choices keep `graft` fast even when mounting a 10-file subfolder from a 3 GB monorepo:
1. **Bare blobless remote cache (`--bare --filter=blob:none`)**: remote clones fetch only Git trees and the exact blobs inside your `mount.from` (never downloading gigabytes of unrelated assets or checking out unused folders on disk). Inspect or prune the cache anytime with `graft cache` / `graft cache clean`.
2. **Remote-first even when locally linked**: `graft link` is purely an optional local accelerator (`graft watch`, `--from-local`, local commits). Whenever you run `graft pull` or `graft status --fetch` on a linked checkout, `graft` non-destructively fetches `origin/<ref>` (without touching your active branch or WIP) and automatically reads `origin/<ref>` if remote is ahead, or your local `<ref>` if you have unpushed local commits.
3. **Zero-worktree direct Git reads + sparse worktree pushes**: `status`, `check`, `doctor`, and `pull` read directly from Git's object database (`git ls-tree` + `git cat-file --batch`) without creating temporary worktrees on disk. Isolated `push --branch` commits check out only `mount.from` (plus ancestor `.gitignore` / `.gitattributes`) while preserving the full repository tree and never mutating your upstream `.git/config`.
4. **Zero header churn**: when `mount.commit` advances on `graft pull`, untouched files that already carry a valid `@graft-source` header are never rewritten on disk — keeping PR diffs minimal, `git blame` clean, and dev bundlers idle.

### What GitHub token permissions does autonomous CI reconciliation need?

Use a **Fine-Grained PAT** (or a dedicated GitHub App installation token) scoped strictly to the specific upstream and consumer repositories with only:
- `Contents: Read and write`
- `Pull requests: Read and write`

Store it as `GRAFT_SYNC_TOKEN` on the participating repos. Never grant org-wide admin scopes.

### How do I remove a mount or completely uninstall `graft`?

There is **zero lock-in** because grafted files are ordinary committed source files in your repository:
- **Detach a single mount while keeping all files in your repo** (default):
  ```bash
  graft remove ui-kit
  ```
- **Detach a mount AND delete the vendored files from disk**:
  ```bash
  graft remove ui-kit --delete-files
  ```
- **Uninstall `graft` completely from a project**:
  Delete `graft.json` (and optional `.graft.local.json`). Your code continues to compile, bundle, test, and deploy identically with zero changes required.
