# Security & Threat Model

`graft` reads and writes files across Git repositories, sometimes driven by untrusted pull requests or automated CI workflows. Every boundary is hardened with defense-in-depth guards and continuously verified in our 118-test security & chaos suite across Linux, macOS, and Windows.

## 1. Untrusted Manifest Protection (`graft.json`)

Because `graft.json` is committed to Git, a malicious PR could try to point a mount at `/etc`, `~/.ssh`, or another local repo on a developer's machine.

- **Committed local paths & `file://` URLs are blocked by default**: `mount.local`, local filesystem paths in `mount.repo`, and `file://` remotes inside `graft.json` throw an error unless the caller explicitly opts in (`GRAFT_ALLOW_MANIFEST_LOCAL=1` / `GRAFT_ALLOW_FILE_REMOTE=1`).
- **Strict path traversal guards**: `mount.from`, `mount.to`, and every key in `mount.files` are validated against `../`, absolute paths, Windows drive letters, NUL bytes, and prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
- **`.git` directory RCE prevention**: no mount path (`from`, `to`, or `files`) may traverse or write into `.git` (preventing `.git/hooks` or `.git/config` injection).
- **Overlapping mount rejection**: two mounts cannot share or nest each other's `mount.to` directories (including case-insensitive APFS/NTFS overlaps).

## 2. Symlink & Windows NTFS Junction Guards

A repository or local folder could contain symlinks pointing outside the repository root to exfiltrate secrets or overwrite host files.

- **Git-tree mode `120000` blocking**: direct Git tree reads inspect every entry's Git mode and reject symlinks inside `mount.from` before reading or writing a single byte.
- **Filesystem `lstatSync` segment walking**: every ancestor directory and leaf file on both upstream and consumer sides is verified with `lstatSync` — blocking POSIX symlinks AND Windows NTFS directory junctions (`fs.symlinkSync(..., "junction")`) across `add`, `pull`, `push`, `check`, `watch`, `remove`, and `doctor`.

## 3. Git Option Injection & Credential Hygiene

- **Option injection prevention**: `assertSafeRepoSpec()`, `assertSafeGitRef()`, and `assertSafeGitCommit()` reject leading-dash arguments (`--upload-pack=...`, `git@-oProxyCommand=...`, `user@-evil:repo`, `ssh://-o...`), whitespace, and control characters, and pass `--` before user-controlled refspecs and pathspecs.
- **Zero credential leakage**: `stripUrlCredentials()` strips HTTP(S) `user:token@` credentials and SSH passwords before writing `graft.json`, `links.json`, `@graft-source` headers, or printing PR URLs.
- **ReDoS-bounded globs**: `include`, `exclude`, and `forked` patterns use bounded regex compilation to prevent catastrophic backtracking on adversarial patterns.

## 4. Atomicity, Concurrency & Cross-OS Safety

- **Atomic file writes**: `writeFileAtomic()` writes to a sibling temporary file and atomically renames (with Windows lock-safe `EBUSY`/`EPERM` retry handling).
- **Cross-process atomic locking**: shared remote cache directories and consumer workspaces use atomic `O_EXCL` lockfiles with atomic `.reclaim` dead-PID recovery — tested under 6-process concurrent `pull` + `push` contention on Linux, macOS, and Windows.
- **Case-only rename safety**: APFS (macOS) and NTFS (Windows) case-insensitive filesystems (`Foo.ts` → `foo.ts` and `Components/` → `components/`) are handled atomically with pre-flight blocker detection and exact Git index updates.
- **Upstream `.gitignore` protection**: `graft` never leaks upstream build artifacts (`.build/`, `target/`, `node_modules/`, etc.) into consumer repos and refuses to push files ignored by upstream `.gitignore`.
- **Protected branch safeguards**: `--force-push` is strictly refused on `main`, `master`, `develop`, `production`, the upstream default branch, or the mount's tracked `ref`.
