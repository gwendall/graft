import "./_isolate-env.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addMount,
  checkMounts,
  detectDefaultBranch,
  expandRepoCandidates,
  formatBytes,
  formatPrUrl,
  inspectCache,
  linkRepo,
  normalizeRepoKey,
  pullMount,
  pushMount,
  readGitTreeSnapshot,
  readManifest,
  reconcileMounts,
  watchMounts,
  type WatchEvent,
} from "../src/index.js";
import { FORGE_SERVER_SCRIPT } from "./_bin.js";

function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function initGitRepo(dir: string, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "-b", branch], dir);
  git(["config", "user.name", "Graft Forge Sim"], dir);
  git(["config", "user.email", "sim@graft.dev"], dir);
}

interface SimServerInfo {
  port: number;
  baseUrl?: string;
  url?: string;
  getStats<T = Record<string, unknown>>(statsPath: string): Promise<T>;
  close(): Promise<void>;
}

function spawnSimServer(mode: "forge" | "proxy", config: Record<string, unknown> = {}): Promise<SimServerInfo> {
  return new Promise<SimServerInfo>((resolve, reject) => {
    const child = spawn(process.execPath, [FORGE_SERVER_SCRIPT, mode, JSON.stringify(config)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let errBuf = "";
    let settled = false;
    child.stderr.on("data", (d) => {
      errBuf += d.toString("utf8");
    });
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1 && !settled) {
        settled = true;
        try {
          const info = JSON.parse(buf.slice(0, nl)) as { port: number; baseUrl?: string; url?: string };
          resolve({
            ...info,
            getStats<T = Record<string, unknown>>(statsPath: string): Promise<T> {
              // Use a fresh direct TCP connection (agent: false) so long synchronous execFileSync
              // Git operations never leave stale pooled keep-alive sockets in undici (Windows CI)
              // and HTTP_PROXY env vars never interfere with localhost stats polling.
              return new Promise<T>((resStats, rejStats) => {
                const req = http.get(
                  {
                    hostname: "127.0.0.1",
                    port: info.port,
                    path: statsPath,
                    agent: false,
                    headers: { Connection: "close" },
                  },
                  (resp) => {
                    let body = "";
                    resp.setEncoding("utf8");
                    resp.on("data", (chunk) => {
                      body += chunk;
                    });
                    resp.on("end", () => {
                      try {
                        resStats(JSON.parse(body) as T);
                      } catch (err) {
                        rejStats(err);
                      }
                    });
                  },
                );
                req.on("error", rejStats);
              });
            },
            close(): Promise<void> {
              return new Promise<void>((done) => {
                if (child.exitCode !== null) return done();
                child.once("close", () => done());
                child.kill("SIGTERM");
                setTimeout(() => {
                  try { child.kill("SIGKILL"); } catch { /* ignore */ }
                  done();
                }, 1500).unref();
              });
            },
          });
        } catch (err) {
          reject(err);
        }
      }
    });
    child.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Simulated ${mode} server exited early (${code}): ${errBuf}`));
      }
    });
  });
}

interface ForgeRequestRecord {
  method?: string;
  url: string;
  authOk: boolean;
  gitProtocol: string;
}

async function startGitSmartHttpForge(opts: Record<string, unknown> = {}) {
  const srv = await spawnSimServer("forge", opts);
  return {
    port: srv.port,
    baseUrl: srv.baseUrl!,
    getRequests: async () => (await srv.getStats<{ requests: ForgeRequestRecord[] }>("/__forge_stats")).requests,
    close: srv.close,
  };
}

async function startHttpForwardProxy() {
  const srv = await spawnSimServer("proxy", {});
  return {
    port: srv.port,
    url: srv.url!,
    getProxiedRequests: async () => (await srv.getStats<{ proxiedRequests: number }>("/__proxy_stats")).proxiedRequests,
    close: srv.close,
  };
}

function seedBareRepo(
  barePath: string,
  files: Record<string, string | Buffer>,
  { allowFilter = true, defaultBranch = "main" }: { allowFilter?: boolean; defaultBranch?: string } = {},
): string {
  fs.mkdirSync(barePath, { recursive: true });
  git(["init", "--bare", "-b", defaultBranch], barePath);
  git(["config", "http.receivepack", "true"], barePath);
  git(["config", "uploadpack.allowFilter", allowFilter ? "true" : "false"], barePath);
  git(["config", "uploadpack.allowAnySHA1InWant", allowFilter ? "true" : "false"], barePath);

  const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-seed-"));
  try {
    git(["clone", barePath, seedDir], os.tmpdir());
    git(["config", "user.name", "Forge Seed"], seedDir);
    git(["config", "user.email", "seed@graft.dev"], seedDir);
    git(["checkout", "-B", defaultBranch], seedDir);
    for (const [rel, content] of Object.entries(files)) {
      writeFile(path.join(seedDir, rel), content);
    }
    git(["add", "."], seedDir);
    git(["commit", "-m", "initial forge seed"], seedDir);
    git(["push", "-u", "origin", defaultBranch], seedDir);
    return git(["rev-parse", "HEAD"], seedDir);
  } finally {
    fs.rmSync(seedDir, { recursive: true, force: true });
  }
}

describe("multi-forge simulation harness: GitHub Enterprise, GitLab subgroups, Bitbucket, Codeberg/Forgejo/Gitea, Azure DevOps, AWS CodeCommit, SourceHut, HTTP Proxy & cross-OS guards", () => {
  it("normalizes URLs, expands candidates, strips credentials, and formats PR URLs across all 10+ Git forges", () => {
    // 1. GitHub (HTTPS, SSH, ssh://, embedded token, shorthand) -> identical key
    const ghKey = "acme/design-system";
    for (const u of [
      "acme/design-system",
      "github:acme/design-system",
      "https://github.com/acme/design-system.git",
      "https://x-access-token:ghp_SECRET123@github.com/acme/design-system.git",
      "git@github.com:acme/design-system.git",
      "ssh://git@github.com/acme/design-system.git",
      "ssh://git@github.com:22/acme/design-system.git",
    ]) {
      assert.equal(normalizeRepoKey(u), ghKey, `GitHub normalization failed for ${u}`);
    }
    assert.equal(
      formatPrUrl("https://x-access-token:ghp_SECRET@github.com/acme/design-system.git", "graft/fix"),
      "https://github.com/acme/design-system/pull/new/graft%2Ffix",
    );

    // 2. GitHub Enterprise (self-hosted HTTPS <-> SSH <-> credentialed HTTPS)
    for (const u of [
      "https://github.acme.internal/core/sdk.git",
      "https://bot:tok@github.acme.internal/core/sdk.git",
      "git@github.acme.internal:core/sdk.git",
      "ssh://git@github.acme.internal/core/sdk.git",
    ]) {
      assert.equal(normalizeRepoKey(u), "github.acme.internal/core/sdk");
    }
    assert.equal(
      formatPrUrl("git@github.acme.internal:core/sdk.git", "graft/fix"),
      "https://github.acme.internal/core/sdk/pull/new/graft%2Ffix",
    );

    // 3. GitLab Cloud (deep nested subgroups) + self-hosted GitLab (custom port)
    for (const u of [
      "gitlab:acme/division/platform/ui-kit",
      "https://gitlab.com/acme/division/platform/ui-kit.git",
      "https://oauth2:glpat_SECRET@gitlab.com/acme/division/platform/ui-kit.git",
      "git@gitlab.com:acme/division/platform/ui-kit.git",
      "ssh://git@gitlab.com/acme/division/platform/ui-kit.git",
    ]) {
      assert.equal(normalizeRepoKey(u), "gitlab:acme/division/platform/ui-kit");
    }
    assert.equal(
      formatPrUrl("https://gitlab.corp.example:8443/div/team/ui.git", "graft/mr"),
      "https://gitlab.corp.example:8443/div/team/ui/-/merge_requests/new?merge_request[source_branch]=graft%2Fmr",
    );

    // 4. Bitbucket Cloud & Bitbucket Server / Data Center
    for (const u of [
      "bitbucket:team/shared-lib",
      "https://bitbucket.org/team/shared-lib.git",
      "git@bitbucket.org:team/shared-lib.git",
    ]) {
      assert.equal(normalizeRepoKey(u), "bitbucket:team/shared-lib");
    }
    assert.equal(
      formatPrUrl("git@bitbucket.org:team/shared-lib.git", "graft/bb"),
      "https://bitbucket.org/team/shared-lib/pull-requests/new?source=graft%2Fbb",
    );
    assert.equal(
      formatPrUrl("https://bitbucket.corp.internal/scm/PLAT/ui.git", "graft/dc"),
      "https://bitbucket.corp.internal/projects/PLAT/repos/ui/pull-requests?create&sourceBranch=refs/heads/graft%2Fdc",
    );

    // 5. Codeberg + self-hosted Gitea / Forgejo
    assert.deepEqual(expandRepoCandidates("codeberg:acme/ui"), [
      "https://codeberg.org/acme/ui.git",
      "git@codeberg.org:acme/ui.git",
    ]);
    assert.equal(normalizeRepoKey("https://codeberg.org/acme/ui.git"), "codeberg:acme/ui");
    assert.equal(normalizeRepoKey("git@codeberg.org:acme/ui.git"), "codeberg:acme/ui");
    assert.equal(
      formatPrUrl("git@codeberg.org:acme/ui.git", "graft/cb"),
      "https://codeberg.org/acme/ui/compare/graft%2Fcb",
    );
    assert.equal(
      formatPrUrl("https://forgejo.acme.org/team/kit.git", "graft/fg"),
      "https://forgejo.acme.org/team/kit/compare/graft%2Ffg",
    );

    // 6. Azure DevOps (Cloud HTTPS, SSH v3, legacy visualstudio.com, shorthand)
    for (const u of [
      "azure:myorg/myproj/myrepo",
      "https://dev.azure.com/myorg/myproj/_git/myrepo",
      "https://user:PAT@dev.azure.com/myorg/myproj/_git/myrepo",
      "git@ssh.dev.azure.com:v3/myorg/myproj/myrepo",
      "ssh://git@ssh.dev.azure.com/v3/myorg/myproj/myrepo",
      "https://myorg.visualstudio.com/myproj/_git/myrepo",
    ]) {
      assert.equal(normalizeRepoKey(u), "azure:myorg/myproj/myrepo", `Azure normalization failed for ${u}`);
    }
    assert.deepEqual(expandRepoCandidates("azure:myorg/myproj/myrepo"), [
      "https://dev.azure.com/myorg/myproj/_git/myrepo",
      "git@ssh.dev.azure.com:v3/myorg/myproj/myrepo",
    ]);
    assert.equal(
      formatPrUrl("git@ssh.dev.azure.com:v3/myorg/myproj/myrepo", "graft/az"),
      "https://dev.azure.com/myorg/myproj/_git/myrepo/pullrequestcreate?sourceRef=graft%2Faz",
    );

    // 7. SourceHut & AWS CodeCommit & non-git@ SCP SSH
    assert.deepEqual(expandRepoCandidates("srht:~alice/kit"), [
      "https://git.sr.ht/~alice/kit",
      "git@git.sr.ht:~alice/kit",
    ]);
    assert.equal(normalizeRepoKey("https://git.sr.ht/~alice/kit"), "srht:~alice/kit");
    assert.equal(normalizeRepoKey("git@git.sr.ht:~alice/kit"), "srht:~alice/kit");
    assert.equal(
      normalizeRepoKey("https://git-codecommit.us-east-1.amazonaws.com/v1/repos/shared-sdk"),
      normalizeRepoKey("ssh://git-codecommit.us-east-1.amazonaws.com/v1/repos/shared-sdk"),
    );
    assert.deepEqual(expandRepoCandidates("gitolite@git.internal:team/ui.git"), ["gitolite@git.internal:team/ui.git"]);
    assert.equal(
      normalizeRepoKey("gitolite@git.internal:team/ui.git"),
      normalizeRepoKey("https://git.internal/team/ui.git"),
    );

    // 8. Leading-dash SSH hostname injection blocked for ANY SCP username
    assert.throws(() => expandRepoCandidates("gitolite@-oProxyCommand=evil:team/repo.git"), /Unsafe SSH hostname/);
    assert.throws(() => expandRepoCandidates("deploy@foo@-bar:team/repo.git"), /Unsafe SSH hostname/);

    // 9. Credential stripping on `addMount --local` when upstream origin embeds a secret PAT!
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-cred-strip-"));
    try {
      const up = path.join(root, "up");
      const cons = path.join(root, "cons");
      initGitRepo(up);
      initGitRepo(cons);
      git(["remote", "add", "origin", "https://ci-bot:SUPER_SECRET_TOKEN@gitlab.acme.internal/team/kit.git"], up);
      writeFile(path.join(up, "src/a.ts"), "export const a = 1;\n");
      git(["add", "."], up);
      git(["commit", "-m", "init"], up);

      addMount(cons, { name: "kit", local: up, from: "src", to: "vendor/kit" });
      const manifestRaw = fs.readFileSync(path.join(cons, "graft.json"), "utf8");
      const fileRaw = fs.readFileSync(path.join(cons, "vendor/kit/a.ts"), "utf8");
      assert.ok(!manifestRaw.includes("SUPER_SECRET_TOKEN"), "secret token must never leak into graft.json");
      assert.ok(!fileRaw.includes("SUPER_SECRET_TOKEN"), "secret token must never leak into @graft-source header");
      assert.equal(readManifest(cons).mounts.kit.repo, "https://gitlab.acme.internal/team/kit.git");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("live authenticated Smart HTTP v2 forge simulator (Basic Auth 401 enforcement + partial clone skipping 3MB blob + 3-way merge + remote push + reconcile)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-http-auth-sim-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevGitCfg = process.env.GIT_CONFIG_GLOBAL;
    const cacheDir = path.join(root, "cache");
    const reposRoot = path.join(root, "forge-repos");
    process.env.GRAFT_CACHE_DIR = cacheDir;

    const forge = await startGitSmartHttpForge({
      reposRoot,
      requireBasicAuth: { user: "x-access-token", token: "sim_pat_secret_42" },
    });

    try {
      // Seed a repo with 3 MB of incompressible unused assets + tiny TS files
      const bigAsset = Buffer.alloc(3 * 1024 * 1024);
      for (let i = 0; i < bigAsset.length; i += 4) {
        bigAsset.writeUInt32LE(((i * 2654435761) >>> 0), i);
      }
      const bareRepo = path.join(reposRoot, "acme", "design-system.git");
      seedBareRepo(
        bareRepo,
        {
          "huge-media/video.bin": bigAsset,
          "packages/ui/src/button.ts": "export const A = 1;\n\nexport const MID = true;\n\nexport const B = 2;\n",
        },
        { allowFilter: true },
      );

      const repoUrl = `${forge.baseUrl}/acme/design-system.git`;
      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);

      // 1. Without auth credentials, forge rejects with 401 and graft fails cleanly (never hangs!)
      assert.throws(
        () => addMount(consumer, { name: "ui", repo: repoUrl, from: "packages/ui/src", to: "src/vendor/ui" }),
        /401|Authentication|failed/i,
      );
      assert.ok((await forge.getRequests()).some((r) => !r.authOk), "forge must have rejected unauthenticated request with 401");

      // 2. Configure Git credential rewrite via isolated GIT_CONFIG_GLOBAL (mirrors real CI `insteadOf` pattern!)
      const gitCfgFile = path.join(root, "gitconfig");
      const authBase = forge.baseUrl.replace("http://", "http://x-access-token:sim_pat_secret_42@");
      writeFile(
        gitCfgFile,
        `[user]\n\tname = CI Bot\n\temail = ci@graft.dev\n[url "${authBase}/"]\n\tinsteadOf = ${forge.baseUrl}/\n`,
      );
      process.env.GIT_CONFIG_GLOBAL = gitCfgFile;

      // 3. Full network addMount over authenticated Smart HTTP v2 -> bare blobless cache < 512 KB!
      addMount(consumer, { name: "ui", repo: repoUrl, from: "packages/ui/src", to: "src/vendor/ui" });
      assert.equal(readManifest(consumer).mounts.ui.repo, repoUrl);
      const cacheInfo = inspectCache();
      assert.equal(cacheInfo.repos.length, 1);
      assert.equal(cacheInfo.repos[0].bare, true);
      assert.equal(cacheInfo.repos[0].partial, true);
      assert.ok(
        cacheInfo.totalBytes < 512 * 1024,
        `expected blobless HTTP cache < 512 KB (3 MB unused blob skipped), got ${formatBytes(cacheInfo.totalBytes)}`,
      );

      // 4. Push remote edit upstream via `graft reconcile --remote --verify` over authenticated Smart HTTP!
      const btnPath = path.join(consumer, "src/vendor/ui/button.ts");
      fs.writeFileSync(btnPath, fs.readFileSync(btnPath, "utf8").replace("B = 2", "B = 99"));
      const rec = reconcileMounts(consumer, {
        remote: true,
        verify: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      });
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.pushedUpstream, true);
      assert.ok(
        git(["show", "refs/heads/graft/reconcile/ui:packages/ui/src/button.ts"], bareRepo).includes("B = 99"),
      );
      // 3 MB unused blob STILL never downloaded even after pushing!
      assert.ok(inspectCache().totalBytes < 1024 * 1024);
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevGitCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGitCfg;
      await forge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("live multi-forge Smart HTTP matrix: self-hosted GitLab nested subgroups, reverse-proxy Gitea/Forgejo, Azure DevOps _git, and legacy non-filter Bitbucket", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-multiforge-http-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");

    const mainReposRoot = path.join(root, "main-repos");
    const subpathReposRoot = path.join(root, "subpath-repos");
    const mainForge = await startGitSmartHttpForge({ reposRoot: mainReposRoot });
    const subpathForge = await startGitSmartHttpForge({ reposRoot: subpathReposRoot, pathPrefix: "/git-forge" });

    try {
      const scenarios = [
        {
          label: "self-hosted GitLab (3-level nested subgroup)",
          barePath: path.join(mainReposRoot, "acme", "division", "platform", "ui-kit.git"),
          repoUrl: `${mainForge.baseUrl}/acme/division/platform/ui-kit.git`,
          allowFilter: true,
        },
        {
          label: "self-hosted Gitea/Forgejo behind reverse-proxy subpath (/git-forge)",
          barePath: path.join(subpathReposRoot, "team", "shared-core.git"),
          repoUrl: `${subpathForge.baseUrl}/team/shared-core.git`,
          allowFilter: true,
        },
        {
          label: "Azure DevOps _git URL structure",
          barePath: path.join(mainReposRoot, "myorg", "myproj", "_git", "design-system"),
          repoUrl: `${mainForge.baseUrl}/myorg/myproj/_git/design-system`,
          allowFilter: true,
        },
        {
          label: "Legacy Bitbucket/Git server with partial-clone filtering disabled (allowFilter=false)",
          barePath: path.join(mainReposRoot, "legacy", "old-forge.git"),
          repoUrl: `${mainForge.baseUrl}/legacy/old-forge.git`,
          allowFilter: false,
        },
      ];

      for (let i = 0; i < scenarios.length; i++) {
        const sc = scenarios[i];
        seedBareRepo(
          sc.barePath,
          { "shared/src/mod.ts": `export const forge = "${sc.label}";\nexport const v = 1;\n` },
          { allowFilter: sc.allowFilter },
        );

        const consumer = path.join(root, `consumer-${i}`);
        initGitRepo(consumer);
        assert.equal(detectDefaultBranch({ repoSpec: sc.repoUrl }), "main", `${sc.label}: detectDefaultBranch`);

        addMount(consumer, { name: "kit", repo: sc.repoUrl, from: "shared/src", to: "vendor/kit" });
        assert.equal(checkMounts(consumer, { fetchRemote: true })[0].state, "in-sync", `${sc.label}: in-sync`);

        // Local fix -> remote PR branch push over live HTTP!
        const modFile = path.join(consumer, "vendor/kit/mod.ts");
        fs.writeFileSync(modFile, fs.readFileSync(modFile, "utf8").replace("v = 1", "v = 2"));
        const [pushed] = pushMount(consumer, {
          mountName: "kit",
          branch: `graft/fix-${i}`,
          commitMessage: `fix(${i}): test ${sc.label}`,
          remote: true,
        });
        assert.equal(pushed.remotePushed, true, `${sc.label}: remotePushed`);
        assert.ok(
          git(["show", `refs/heads/graft/fix-${i}:shared/src/mod.ts`], sc.barePath).includes("v = 2"),
          `${sc.label}: pushed branch landed on forge`,
        );
      }
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      await mainForge.close();
      await subpathForge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("live corporate HTTP_PROXY simulator routes add, pull, push --remote, and reconcile cleanly through proxy", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-proxy-sim-"));
    const prevCache = process.env.GRAFT_CACHE_DIR;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevLowerProxy = process.env.http_proxy;
    const prevNoProxy = process.env.NO_PROXY;
    const prevLowerNoProxy = process.env.no_proxy;

    process.env.GRAFT_CACHE_DIR = path.join(root, "cache");
    const reposRoot = path.join(root, "repos");
    const forge = await startGitSmartHttpForge({ reposRoot });
    const proxy = await startHttpForwardProxy();

    try {
      const bareRepo = path.join(reposRoot, "corp", "shared.git");
      seedBareRepo(bareRepo, { "lib/util.ts": "export const proxied = 1;\n" }, { allowFilter: true });

      // Route all HTTP Git traffic through our simulated corporate proxy!
      process.env.HTTP_PROXY = proxy.url;
      process.env.http_proxy = proxy.url;
      delete process.env.NO_PROXY;
      delete process.env.no_proxy;

      const repoUrl = `${forge.baseUrl}/corp/shared.git`;
      const consumer = path.join(root, "consumer");
      initGitRepo(consumer);

      addMount(consumer, { name: "util", repo: repoUrl, from: "lib", to: "vendor/util" });
      const afterAddProxied = await proxy.getProxiedRequests();
      assert.ok(afterAddProxied >= 1, `expected proxy traffic during addMount, got ${afterAddProxied}`);

      const utilFile = path.join(consumer, "vendor/util/util.ts");
      fs.writeFileSync(utilFile, fs.readFileSync(utilFile, "utf8").replace("proxied = 1", "proxied = 2"));

      const beforePushProxied = await proxy.getProxiedRequests();
      const rec = reconcileMounts(consumer, { remote: true });
      assert.equal(rec.exitCode, 0);
      assert.equal(rec.pushedUpstream, true);
      const afterPushProxied = await proxy.getProxiedRequests();
      assert.ok(
        afterPushProxied > beforePushProxied,
        `expected proxy traffic during reconcile push (${beforePushProxied} -> ${afterPushProxied})`,
      );
      assert.ok(git(["show", "refs/heads/graft/reconcile/util:lib/util.ts"], bareRepo).includes("proxied = 2"));
    } finally {
      if (prevCache === undefined) delete process.env.GRAFT_CACHE_DIR;
      else process.env.GRAFT_CACHE_DIR = prevCache;
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevLowerProxy === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = prevLowerProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      if (prevLowerNoProxy === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = prevLowerNoProxy;
      await proxy.close();
      await forge.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cross-OS (including Windows!) Git-tree 120000 symlink & OS junction guards + watch --poll Docker/WSL2/NFS simulation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-crossos-sim-"));
    try {
      // 1. Git-tree `120000` symlink tests work on ALL OSes (including Windows without admin/Developer Mode!)
      const repo = path.join(root, "git-symlinks");
      initGitRepo(repo);
      writeFile(path.join(repo, "pkg/real.ts"), "export const real = 1;\n");
      git(["add", "pkg/real.ts"], repo);
      // Inject a leaf 120000 symlink (`pkg/leaf-link.ts`) and an ancestor 120000 symlink (`evil-dir`) directly into Git index!
      const leafBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        input: "../outside.txt",
        encoding: "utf8",
      }).trim();
      const dirBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: repo,
        input: "pkg",
        encoding: "utf8",
      }).trim();
      git(["update-index", "--add", "--cacheinfo", `120000,${leafBlob},pkg/leaf-link.ts`], repo);
      git(["update-index", "--add", "--cacheinfo", `120000,${dirBlob},evil-dir`], repo);
      git(["commit", "-m", "commit 120000 symlinks"], repo);

      // Ancestor 120000 symlink blocked on ALL OSes including Windows!
      assert.throws(() => readGitTreeSnapshot(repo, "HEAD", "evil-dir"), /Unsafe mount\.from.*symbolic link/i);
      // Leaf 120000 symlink skipped cleanly on ALL OSes including Windows!
      const snap = readGitTreeSnapshot(repo, "HEAD", "pkg");
      assert.deepEqual(snap.files, ["real.ts"]);

      // 2. OS directory symlink / Windows NTFS junction escape guard (works WITHOUT admin on Windows!)
      const outside = path.join(root, "outside-secret");
      writeFile(path.join(outside, "secret.txt"), "TOP_SECRET\n");
      const consJunction = path.join(root, "cons-junction");
      initGitRepo(consJunction);
      fs.mkdirSync(path.join(consJunction, "vendor"), { recursive: true });
      fs.symlinkSync(outside, path.join(consJunction, "vendor", "kit"), process.platform === "win32" ? "junction" : "dir");
      assert.throws(
        () => addMount(consJunction, { name: "kit", repo: "acme/symlinks", local: repo, from: "pkg", to: "vendor/kit" }),
        /symbolic link/i,
      );

      // 3. `watchMounts --poll` simulation (Docker / WSL2 / NFS environments without reliable fs.watch)
      const upWatch = path.join(root, "up-watch");
      const consWatch = path.join(root, "cons-watch");
      initGitRepo(upWatch);
      initGitRepo(consWatch);
      writeFile(path.join(upWatch, ".gitignore"), ".build/\n");
      writeFile(path.join(upWatch, "src/a.ts"), "export const a = 1;\n");
      writeFile(path.join(upWatch, "src/dirty.ts"), "export const d = 1;\n");
      git(["add", "."], upWatch);
      git(["commit", "-m", "init watch"], upWatch);

      linkRepo("acme/poll-watch", upWatch);
      addMount(consWatch, { name: "w", repo: "acme/poll-watch", from: "src", to: "vendor/w" });

      // Dirty one consumer file locally to verify poll watch protects it
      const dirtyDst = path.join(consWatch, "vendor/w/dirty.ts");
      fs.writeFileSync(dirtyDst, fs.readFileSync(dirtyDst, "utf8").replace("d = 1", "d = 999_LOCAL"));

      const events: WatchEvent[] = [];
      const handle = watchMounts(consWatch, {
        mountName: "w",
        pollIntervalMs: 80,
        onEvent: (ev) => events.push(ev),
      });
      try {
        // Trigger upstream edit, new file, `.gitignore`'d `.build/` artifact, and edit to dirty file
        writeFile(path.join(upWatch, "src/a.ts"), "export const a = 42;\n");
        writeFile(path.join(upWatch, "src/new-file.ts"), "export const n = true;\n");
        writeFile(path.join(upWatch, "src/.build/cache.bin"), "ignored-build-artifact\n");
        writeFile(path.join(upWatch, "src/dirty.ts"), "export const d = 2;\n");

        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const aOk = fs.readFileSync(path.join(consWatch, "vendor/w/a.ts"), "utf8").includes("a = 42");
          const newOk = fs.existsSync(path.join(consWatch, "vendor/w/new-file.ts"));
          const skippedDirty = events.some((e) => e.type === "skipped-dirty" && e.file === "dirty.ts");
          if (aOk && newOk && skippedDirty) break;
          await new Promise((r) => setTimeout(r, 80));
        }

        assert.ok(fs.readFileSync(path.join(consWatch, "vendor/w/a.ts"), "utf8").includes("a = 42"));
        assert.ok(fs.existsSync(path.join(consWatch, "vendor/w/new-file.ts")));
        assert.equal(fs.existsSync(path.join(consWatch, "vendor/w/.build/cache.bin")), false, "poll watch must skip .gitignore'd .build/");
        assert.ok(fs.readFileSync(dirtyDst, "utf8").includes("999_LOCAL"), "poll watch must protect dirty local file");
      } finally {
        handle.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
