# Manifest & Configuration Files

`graft` separates **shared team truth** (committed in Git) from **personal machine paths** (stored privately outside Git).

## 1. `graft.json` (Committed in Consumer Repo)

`graft.json` lives at your consumer repository root and contains zero machine-specific paths. Keys are deterministically sorted so merges stay clean across teammates.

```json
{
  "version": 1,
  "mounts": {
    "ui-kit": {
      "repo": "acme/design-system",
      "from": "packages/ui/src",
      "to": "src/vendor/ui-kit",
      "ref": "main",
      "mode": "both",
      "exclude": ["**/*.{test,spec}.*"],
      "forked": ["theme.ts"],
      "header": true,
      "commit": "a1b2c3d4e5f6789012345678901234567890abcd",
      "files": {
        "Composer.tsx": "sha256:8f3e...",
        "Lightbox.tsx": "sha256:1c9a...",
        "theme.ts": "sha256:4d20..."
      }
    }
  }
}
```

### Mount Fields

| Field | Type | Description |
|---|---|---|
| `repo` | `string` | Portable upstream Git specifier (`owner/repo`, `gitlab:...`, `bitbucket:...`, `codeberg:...`, `srht:...`, `azure:...`, or credential-free HTTPS/SSH URL). |
| `from` | `string` | Relative POSIX path inside upstream repo (or `.` for root). |
| `to` | `string` | Relative POSIX destination path inside consumer repo. |
| `ref` | `string` | Tracked Git branch, tag, or exact 40-char commit SHA. |
| `mode` | `"both" \| "pull"` | Optional. `"pull"` prevents accidental pushes upstream unless `--force` is passed. |
| `include` | `string[]` | Optional glob whitelist of relative paths under `from`. |
| `exclude` | `string[]` | Optional glob blacklist (e.g. `["**/*.test.*"]`). |
| `forked` | `string[]` | Optional glob list of intentional consumer forks (still 3-way merged on pull, never pushed upstream, ignored by `graft check`). |
| `header` | `boolean` | Whether to stamp `@graft-source` provenance headers (default: `true`). |
| `commit` | `string` | Last synced upstream commit SHA (base ancestor for 3-way merges). |
| `fileCommits` | `Record<string, string>` | Optional per-file base commit SHAs preserved during deferred/partial merges. |
| `files` | `Record<string, string>` | Map of relative paths to canonical `sha256:...` hashes (header stripped, LF normalized). |

## 2. `graft.source.json` (Optional, Committed in Upstream Source Folder)

Place an optional `graft.source.json` at the root of any shared upstream folder (`mount.from`) to declare pure metadata for every consumer repository. Graft reads it automatically on `add`, `pull`, `check`, `status`, `doctor`, and `reconcile`, never copies it into consumer mount directories, and never deletes it on `graft push`.

```json
{
  "version": 1,
  "peerDependencies": {
    "react-native-keyboard-controller": "^1.25.0",
    "react-native-reanimated": "^4.0.0"
  },
  "nativeRebuild": true,
  "defaultExclude": ["**/*.test.*", "**/*.stories.*"],
  "notes": "Requires a new native EAS build when react-native-keyboard-controller is added or bumped."
}
```

| Field | Type | Description |
|---|---|---|
| `version` | `1` | Schema version (must be `1`). |
| `peerDependencies` | `Record<string, string>` | Required npm packages and semver ranges audited against the consumer's nearest `package.json` (walking up to repo root). |
| `nativeRebuild` | `boolean` | Flags whether updates to this mount may require a native binary rebuild (e.g. Expo/EAS build rather than JS-only OTA). |
| `defaultExclude` | `string[]` | Default exclude globs automatically inherited when consumers run `graft add` without custom `--exclude` flags. |
| `notes` | `string` | Short migration or operational note surfaced in `graft reconcile` PR descriptions. |

## 3. `~/.config/graft/links.json` (Machine-Global, Private)

Managed by `graft link <owner/repo> <local-path>`. Respects `$XDG_CONFIG_HOME` and `$GRAFT_CONFIG_DIR`.

```json
{
  "version": 1,
  "repos": {
    "acme/design-system": "/Users/alice/code/design-system",
    "gitlab:acme/platform/core": "/Users/alice/code/core"
  }
}
```

## 4. `.graft.local.json` (Project-Local, Auto-Excluded)

Created when you run `graft add --local <dir>` or `graft link <mount> <dir> --project`. Automatically added to `.git/info/exclude` so it never pollutes `git status` or tracked `.gitignore`.

```json
{
  "version": 1,
  "mounts": {
    "ui-kit": "../design-system"
  }
}
```

## 5. Environment Variables

| Variable | Purpose |
|---|---|
| `GRAFT_LOCAL_<MOUNT_NAME>` | Override local upstream checkout path for a specific mount (upper snake-case). |
| `GRAFT_GIT_PROTOCOL` | Set to `ssh` to prefer SSH over HTTPS when expanding shorthands (`owner/repo`, `gitlab:...`, etc.). |
| `GRAFT_CACHE_DIR` | Override remote bare blobless cache directory (default: `~/.cache/graft`). |
| `GRAFT_CONFIG_DIR` | Override global links config directory (default: `~/.config/graft`). |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | Standard corporate proxy support inherited by Git. |
| `NO_COLOR` | Disable ANSI colors in CLI output. |
