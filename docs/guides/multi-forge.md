# Multi-Forge Support & Enterprise Networks

`graft` has **zero GitHub lock-in**. Under the hood, it speaks standard Git over HTTPS and SSH — meaning it works identically across every major hosted forge, self-hosted Git instance, reverse proxy, and corporate `HTTP_PROXY`.

## Supported Forges Matrix

| Forge / Host | Shorthand (`--repo`) | Full HTTPS / SSH / SCP URLs | Auto PR / MR Link |
|---|---|---|---|
| **GitHub** | `owner/repo` or `github:owner/repo` | `https://github.com/owner/repo.git`, `git@github.com:owner/repo.git` | `/pull/new/<branch>` |
| **GitHub Enterprise** | — | `https://github.corp.internal/org/repo.git`, `git@github.corp.internal:org/repo.git` | `/pull/new/<branch>` |
| **GitLab Cloud** | `gitlab:group/sub/repo` | `https://gitlab.com/a/b/c/repo.git`, `git@gitlab.com:a/b/c/repo.git` | `/-/merge_requests/new` |
| **Self-Hosted GitLab** | — | `https://gitlab.internal:8443/team/sub/repo.git`, `ssh://git@gitlab.internal:2222/...` | `/-/merge_requests/new` |
| **Bitbucket Cloud** | `bitbucket:workspace/repo` | `https://bitbucket.org/ws/repo.git`, `git@bitbucket.org:ws/repo.git` | `/pull-requests/new` |
| **Bitbucket Server / DC** | — | `https://bitbucket.corp.io/scm/PROJ/repo.git`, `ssh://git@bitbucket.corp.io:7999/PROJ/repo.git` | `/projects/<PROJ>/repos/<repo>/pull-requests` |
| **Codeberg** | `codeberg:org/repo` | `https://codeberg.org/org/repo.git`, `git@codeberg.org:org/repo.git` | `/compare/<branch>` |
| **Gitea & Forgejo** | — | `https://forgejo.internal/git-forge/org/repo.git` (including reverse-proxy subpaths) | `/compare/<branch>` |
| **Azure DevOps** | `azure:org/project/repo` | `https://dev.azure.com/org/proj/_git/repo`, `git@ssh.dev.azure.com:v3/org/proj/repo`, `*.visualstudio.com` | `/pullrequestcreate` |
| **AWS CodeCommit** | — | `https://git-codecommit.us-east-1.amazonaws.com/v1/repos/my-repo`, `ssh://APKAI...@git-codecommit...` | — |
| **SourceHut** | `srht:~user/repo` or `sourcehut:~user/repo` | `https://git.sr.ht/~user/repo`, `git@git.sr.ht:~user/repo` | — |
| **Self-Hosted / Gitolite** | — | Any `https://`, `http://`, `ssh://`, or `user@host:path` remote | — |

## Seamless HTTPS ↔ SSH Normalization

`normalizeRepoKey()` maps HTTPS, `ssh://`, SCP (`git@host:path`), and shorthands for the same repository to **one canonical key**.

That means a teammate who prefers SSH (`git@gitlab.com:acme/platform/ui.git`) and a CI runner using HTTPS (`https://gitlab.com/acme/platform/ui.git`) share the exact same `graft link` key and remote cache entry.

To prefer SSH when expanding shorthands (`owner/repo`, `gitlab:...`, `codeberg:...`, `azure:...`):

```bash
export GRAFT_GIT_PROTOCOL=ssh
```

## Examples by Forge

### GitLab Nested Subgroups

```bash
graft add core-ui \
  --repo gitlab:acme/platform/design/core-ui \
  --from packages/tokens \
  --to src/vendor/tokens
```

### Azure DevOps

```bash
graft add billing-sdk \
  --repo azure:contoso/payments/billing-sdk \
  --from src/client \
  --to libs/billing-client
```

### Self-Hosted Forgejo / Gitea Behind a Reverse Proxy

```bash
graft add shared-utils \
  --repo https://code.internal.dev/git/core/shared-utils.git \
  --from utils \
  --to src/vendor/utils
```

### Codeberg & SourceHut

```bash
graft add parser --repo codeberg:open-org/parser --from src --to vendor/parser
graft add lib    --repo srht:~alice/tiny-lib    --from lib --to vendor/tiny-lib
```

## Authentication & Credential Hygiene

`graft` relies on your standard Git credential configuration (SSH agent, macOS Keychain, Git Credential Manager, `.netrc`, or Git `insteadOf` rules in CI):

```bash
# Recommended in CI (never puts secrets in graft.json!)
git config --global \
  url."https://oauth2:${GITLAB_TOKEN}@gitlab.internal/".insteadOf \
  "https://gitlab.internal/"
```

Even if someone has embedded credentials in a local `origin` URL (`https://user:secret_pat@forge.internal/org/repo.git`), `graft`'s `stripUrlCredentials()` strips usernames and passwords before writing `graft.json`, `links.json`, `@graft-source` headers, or printing PR links.

## Corporate HTTP Proxies & Legacy Git Servers

- **Proxies**: `graft` inherits standard `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and Git `http.proxy` configuration automatically.
- **Legacy servers without partial clone support**: If your internal Git server disables `uploadpack.allowFilter` (e.g. older Bitbucket Server or Gitea instances), `graft` detects it and transparently falls back to standard shallow clones.
- Every single scenario above (authenticated Smart HTTP v2, nested GitLab subgroups, reverse-proxy subpath Gitea/Forgejo, Azure DevOps `_git`, legacy non-filter servers, and live `HTTP_PROXY` routing) is continuously verified against live servers in `test/forges-simulation.test.mjs` across Linux, macOS, and Windows CI.
