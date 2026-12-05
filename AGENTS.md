# AGENTS.md - Working with `graft`

When working in a repository that contains a `graft.json` file or files starting with `@graft-source`:

1. **Check status first:** run `graft status --json` to see which folders are synced from upstream source repositories and whether any local edits exist.
2. **Prefer editing the upstream source** when a local checkout is available (`local` field in `graft.json`), then run `graft pull` in the consumer repo.
3. **If you fix a bug directly in a grafted copy** while debugging the consumer app, run `graft push --branch graft/<short-name> --commit "<message>"` so the fix flows back upstream cleanly with provenance headers stripped.
4. **Never manually delete `@graft-source` headers** or hand-edit file hashes in `graft.json`; let `graft pull` and `graft push` manage the lockfile.
5. **Run `graft check`** before opening a PR to verify no unintended local drift was left behind.
