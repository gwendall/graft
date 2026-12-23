---
name: graft
description: Network-first source-synced vendoring across Git repositories (HTTPS/SSH, zero local clone required) without monorepos, private npm registries, or symlinks. Supports real Git 3-way merge, worktree-isolated bidirectional PR pushes, intentional per-file forks, optional local watch, and AI-agent provenance headers.
---

# Using `graft`

1. Inspect mounts, drift, and machine health: `graft status --json` or `graft doctor --json`
2. Add a new source mount (keeps `graft.json` portable): `graft add <name> --repo <owner/repo> --from <src> --to <dst> [--local <path>]`
3. Link an upstream repo once per machine: `graft link <owner/repo> <local-path>`
4. Pull upstream updates safely (real Git 3-way merge, ignores dirty upstream WIP by default): `graft pull [name]`
5. Push local fixes back upstream via an isolated worktree (works even without a local upstream clone!): `graft push [name] --branch graft/<slug> --commit "<msg>" [--remote]`
6. Live local mirror during development (safe for Expo/Metro/Next/Vite; add `--poll` in Docker/WSL2): `graft watch [name]`
7. Autonomous bidirectional reconciliation (pull + 3-way merge + idempotent upstream PR branch + optional verify + changelog/exports/peerDeps PR body): `graft reconcile [name] [--mode both|pull|push] [--remote] [--verify "<cmd>"] [--pr-body <file>] [--json]`
8. Reusable GitHub Actions (reconcile + fault-isolated upstream fan-out) & CI self-maintenance: `uses: gwendall/graft@v0` (`@v0.8.0`) & `uses: gwendall/graft/fanout@v0`, plus `graft init ci`, `graft doctor --fix [--github]`, and `graft doctor --scan <dir>`
9. Optional upstream metadata (`graft.source.json` in `mount.from`): declares `peerDependencies`, `nativeRebuild`, `defaultExclude`, and `notes`
10. Inspect or prune the bare blobless remote cache: `graft cache` / `graft cache clean`
11. Remove a mount cleanly: `graft remove <name> [--delete-files]`
12. Enforce zero drift in CI: `graft check`
