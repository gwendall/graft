# AGENTS.md - Working with `graft`

When working in a repository that contains a `graft.json` file or files starting with `@graft-source`:

1. **Check status first:** run `graft status --json` (or `graft doctor --json`) to see which folders are synced from upstream repositories, how each source resolves on this machine, and whether any local edits exist.
2. **Never commit personal machine paths into `graft.json`:** use `graft link <owner/repo> <local-path>` (machine-global) or `--local <path>` (stored privately in `.graft.local.json` via `.git/info/exclude`).
3. **Prefer editing the upstream source** when you have a local checkout linked, then run `graft pull` in the consumer repo. (`graft pull` safely reads the tracked Git `ref` without pulling another agent's dirty WIP unless you explicitly pass `--from-local`.)
4. **If you fix a bug directly in a grafted copy** while debugging the consumer app, run `graft push <mount> --branch graft/<short-name> --commit "<message>" --remote` so the fix flows back upstream cleanly via an isolated worktree with provenance headers stripped.
5. **Never manually delete `@graft-source` headers** or hand-edit file hashes in `graft.json`; let `graft pull` and `graft push` manage the lockfile.
6. **Run `graft check`** before opening a PR to verify no unintended local drift was left behind.
