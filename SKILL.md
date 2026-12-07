---
name: graft
description: Sync shared source folders across Git repositories without monorepos, private npm registries, or symlinks. Supports machine-portable links, instant local watch, 3-way Git merge, worktree-isolated bidirectional upstream push, and AI-agent provenance headers.
---

# Using `graft`

1. Inspect mounts, drift, and machine health: `graft status --json` or `graft doctor --json`
2. Add a new source mount (keeps `graft.json` portable): `graft add <name> --repo <owner/repo> --from <src> --to <dst> [--local <path>]`
3. Link an upstream repo once per machine: `graft link <owner/repo> <local-path>`
4. Pull upstream updates safely (real Git 3-way merge, ignores dirty upstream WIP by default): `graft pull [name]`
5. Push local fixes back upstream via an isolated worktree (works even without a local upstream clone!): `graft push [name] --branch graft/<slug> --commit "<msg>" [--remote]`
6. Live local mirror during development (safe for Expo/Metro/Next/Vite; add `--poll` in Docker/WSL2): `graft watch [name]`
7. Autonomous bidirectional reconciliation (pull + 3-way merge + idempotent upstream PR branch + optional verify): `graft reconcile [name] [--mode both|pull|push] [--remote] [--verify "<cmd>"] [--json]`
8. Remove a mount cleanly: `graft remove <name> [--delete-files]`
9. Enforce zero drift in CI: `graft check`
