# README Recordings

Both README GIFs are recorded reproducibly against real local bare Git repositories in `/tmp/graft-demo` (mapped via a demo-scoped `HOME/.gitconfig` using `insteadOf https://github.com/` so zero network traffic or real GitHub repos are touched).

| Recording | Source | What it demonstrates |
|---|---|---|
| `docs/assets/demo-workflow.gif` | `docs/demo/workflow.tape` | Network-first `graft add --fork`, `@graft-source` provenance headers, concurrent edits + forked `theme.ts`, real Git 3-way `graft pull`, and worktree-isolated `graft push --branch ... --remote` with headers stripped |
| `docs/assets/demo-reconcile.gif` | `docs/demo/reconcile.tape` | Autonomous CI `graft reconcile --remote --verify`: failing tests abort upstream push (`exit 3`), passing tests push PR branch (`exit 0`), and repeated cron runs stay idempotent (`remote=up-to-date`) |

## Regenerating the GIFs

Requires [VHS](https://github.com/charmbracelet/vhs) (`brew install vhs`) and `ffmpeg`:

```bash
mkdir -p docs/assets
vhs docs/demo/workflow.tape
vhs docs/demo/reconcile.tape
```
