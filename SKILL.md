---
name: graft
description: Sync shared source folders across Git repositories without monorepos, private npm registries, or symlinks. Supports instant local watch, 3-way Git merge, bidirectional upstream push, and AI-agent provenance headers.
---

# Using `graft`

1. Inspect mounts and drift: `graft status --json`
2. Add a new source mount: `graft add <name> --repo <owner/repo> --local <path> --from <src> --to <dst>`
3. Pull upstream updates (with automatic Git 3-way merge): `graft pull [name]`
4. Push local consumer fixes back to the upstream repo: `graft push [name] --branch <branch> --commit "<msg>"`
5. Live local mirror during development (safe for Expo/Metro/Next/Vite): `graft watch [name]`
6. Enforce zero drift in CI: `graft check`
