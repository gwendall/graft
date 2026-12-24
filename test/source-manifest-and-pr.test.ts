import "./_isolate-env.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  addMount,
  checkMounts,
  checkPeerDependencies,
  diffExportedSymbols,
  doctorMounts,
  extractExportedSymbols,
  formatReconcilePrMarkdown,
  parseSourceManifest,
  pullMount,
  pushMount,
  reconcileMounts,
  satisfiesVersionRange,
} from "../src/index.js";

process.env.GRAFT_ALLOW_FILE_REMOTE = "1";

import { GRAFT_BIN as BIN } from "./_bin.js";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string, { bare = false }: { bare?: boolean } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  if (bare) {
    git(["init", "--bare", "-b", "main"], dir);
    return;
  }
  git(["init", "-b", "main"], dir);
  git(["config", "user.name", "Graft Test"], dir);
  git(["config", "user.email", "test@graft.local"], dir);
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("graft.source.json (upstream source manifest & peerDependencies)", () => {
  it("parses valid source manifests and rejects unsafe/invalid ones", () => {
    const valid = parseSourceManifest(
      JSON.stringify({
        version: 1,
        peerDependencies: {
          "react-native-keyboard-controller": "^1.25.0",
          "@shopify/flash-list": ">=1.6.0",
        },
        nativeRebuild: true,
        defaultExclude: ["**/*.test.*", "**/*.stories.*"],
        notes: "Requires EAS native rebuild when keyboard-controller is bumped.",
      }),
    );
    assert.equal(valid.version, 1);
    assert.equal(valid.nativeRebuild, true);
    assert.deepEqual(valid.defaultExclude, ["**/*.test.*", "**/*.stories.*"]);
    assert.equal(valid.peerDependencies?.["react-native-keyboard-controller"], "^1.25.0");

    assert.throws(() => parseSourceManifest("not json"), /Failed to parse/);
    assert.throws(() => parseSourceManifest(JSON.stringify({ version: 2 })), /Unsupported version/);
    assert.throws(
      () => parseSourceManifest(JSON.stringify({ peerDependencies: { "BAD PKG; rm -rf": "^1.0.0" } })),
      /Invalid package name/,
    );
    assert.throws(
      () => parseSourceManifest(JSON.stringify({ nativeRebuild: "yes" })),
      /Invalid "nativeRebuild"/,
    );
  });

  it("evaluates zero-dep semver ranges accurately without false positives on workspace/catalog specs", () => {
    assert.equal(satisfiesVersionRange("1.25.0", "^1.25.0"), true);
    assert.equal(satisfiesVersionRange("1.26.2", "^1.25.0"), true);
    assert.equal(satisfiesVersionRange("2.0.0", "^1.25.0"), false);
    assert.equal(satisfiesVersionRange("1.24.9", "^1.25.0"), false);
    assert.equal(satisfiesVersionRange("~1.25.3", "~1.25.0"), true);
    assert.equal(satisfiesVersionRange("1.26.0", "~1.25.0"), false);
    assert.equal(satisfiesVersionRange("0.13.4", "^0.13.0"), true);
    assert.equal(satisfiesVersionRange("0.14.0", "^0.13.0"), false);
    assert.equal(satisfiesVersionRange("1.8.0", ">=1.6.0 <2.0.0"), true);
    assert.equal(satisfiesVersionRange("2.1.0", ">=1.6.0 <2.0.0"), false);
    assert.equal(satisfiesVersionRange("workspace:*", "^1.25.0"), true);
    assert.equal(satisfiesVersionRange("catalog:", "^1.25.0"), true);
    assert.equal(satisfiesVersionRange("1.5.0", "1.x || 2.x"), true);
  });

  it("inherits defaultExclude on add, excludes graft.source.json from consumer copy, audits peerDeps, and never deletes graft.source.json on push", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-src-manifest-"));
    try {
      const bareOrigin = path.join(root, "origin.git");
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");

      initGitRepo(bareOrigin, { bare: true });
      initGitRepo(upstream);
      git(["remote", "add", "origin", bareOrigin], upstream);

      writeFile(
        path.join(upstream, "shared/ui/graft.source.json"),
        JSON.stringify(
          {
            version: 1,
            peerDependencies: {
              "react-native-keyboard-controller": "^1.25.0",
              "react-native-reanimated": "^4.0.0",
            },
            nativeRebuild: true,
            defaultExclude: ["**/*.stories.*", "**/*.test.*"],
            notes: "Run EAS prebuild when adding react-native-keyboard-controller.",
          },
          null,
          2,
        ) + "\n",
      );
      writeFile(path.join(upstream, "shared/ui/index.ts"), "export const ChatFrame = () => null;\n");
      writeFile(path.join(upstream, "shared/ui/ChatFrame.stories.tsx"), "export default {};\n");
      writeFile(path.join(upstream, "shared/ui/ChatFrame.test.ts"), "export {};\n");
      git(["add", "-A"], upstream);
      git(["commit", "-m", "feat(ui): initial kit with source manifest"], upstream);
      git(["push", "-u", "origin", "main"], upstream);

      initGitRepo(consumer);
      writeFile(
        path.join(consumer, "apps/mobile/package.json"),
        JSON.stringify(
          {
            name: "@app/mobile",
            dependencies: {
              "react-native-reanimated": "3.15.0",
            },
          },
          null,
          2,
        ) + "\n",
      );
      git(["add", "-A"], consumer);
      git(["commit", "-m", "init consumer"], consumer);

      const [added] = addMount(consumer, {
        name: "ui",
        repo: pathToFileURL(bareOrigin).href,
        from: "shared/ui",
        to: "apps/mobile/src/vendor/ui",
        ref: "main",
      });

      // graft.source.json + stories + tests are NEVER copied into consumer!
      assert.equal(fs.existsSync(path.join(consumer, "apps/mobile/src/vendor/ui/graft.source.json")), false);
      assert.equal(fs.existsSync(path.join(consumer, "apps/mobile/src/vendor/ui/ChatFrame.stories.tsx")), false);
      assert.equal(fs.existsSync(path.join(consumer, "apps/mobile/src/vendor/ui/ChatFrame.test.ts")), false);
      assert.equal(fs.existsSync(path.join(consumer, "apps/mobile/src/vendor/ui/index.ts")), true);

      // Peer dependencies audited against nearest apps/mobile/package.json!
      assert.equal(added.sourceManifest?.nativeRebuild, true);
      const kbDep = added.peerDependencies?.find((d) => d.name === "react-native-keyboard-controller");
      const reanimDep = added.peerDependencies?.find((d) => d.name === "react-native-reanimated");
      assert.equal(kbDep?.status, "missing");
      assert.equal(kbDep?.packageJson, "apps/mobile/package.json");
      assert.equal(reanimDep?.status, "incompatible");
      assert.equal(reanimDep?.installed, "3.15.0");

      // checkMounts & doctorMounts surface peerDependency warnings
      const [checked] = checkMounts(consumer, { fetchRemote: false });
      assert.equal(checked.state, "in-sync");
      assert.equal(checked.peerDependencies?.length, 2);
      const doc = doctorMounts(consumer, { fetchRemote: false });
      assert.ok(doc.warnings.some((w) => w.includes('missing peerDependency "react-native-keyboard-controller"')));
      assert.ok(doc.warnings.some((w) => w.includes("nativeRebuild=true")));

      // Pushing a local edit must NEVER delete upstream's graft.source.json!
      const idxPath = path.join(consumer, "apps/mobile/src/vendor/ui/index.ts");
      fs.writeFileSync(idxPath, fs.readFileSync(idxPath, "utf8") + "export const EXTRA = 1;\n", "utf8");
      const [pushed] = pushMount(consumer, "ui", {
        branch: "graft/test-keep-source-manifest",
        commitMessage: "feat: add EXTRA",
        remote: true,
      });
      assert.deepEqual(pushed.deleted, []);
      assert.deepEqual(pushed.pushed, ["index.ts"]);

      // Verify upstream pushed branch still contains shared/ui/graft.source.json!
      git(["fetch", "origin", "graft/test-keep-source-manifest"], upstream);
      const remoteManifest = git(
        ["show", "FETCH_HEAD:shared/ui/graft.source.json"],
        upstream,
      );
      assert.match(remoteManifest, /react-native-keyboard-controller/);

      // Direct unit check on checkPeerDependencies when deps are satisfied
      writeFile(
        path.join(consumer, "apps/mobile/package.json"),
        JSON.stringify({
          dependencies: {
            "react-native-keyboard-controller": "1.25.0",
            "react-native-reanimated": "~4.7.1",
          },
        }),
      );
      const okDeps = checkPeerDependencies(consumer, "apps/mobile/src/vendor/ui", added.sourceManifest?.peerDependencies);
      assert.ok(okDeps.every((d) => d.status === "ok"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("upstream changelog, public export diff, stagedPaths, and --pr-body", () => {
  it("extracts and diffs JS/TS exported symbols cleanly", () => {
    const before = `
      // export const CommentedOut = 1;
      export const FOO = 1;
      export function oldHelper() {}
      export { alpha, beta as betaRenamed } from "./x";
    `;
    const after = `
      export const FOO = 2;
      export async function newHelper() {}
      export interface SmoothMotionProps { x: number; }
      export { alpha, gamma as newExport } from "./x";
    `;
    assert.deepEqual(extractExportedSymbols(before, "index.ts"), ["FOO", "alpha", "betaRenamed", "oldHelper"]);
    const diff = diffExportedSymbols([{ rel: "index.ts", beforeText: before, afterText: after }]);
    assert.deepEqual(diff.added, ["SmoothMotionProps", "newExport", "newHelper"]);
    assert.deepEqual(diff.removed, ["betaRenamed", "oldHelper"]);
  });

  it("populates changelog, exportDiff, stagedPaths, prTitle, prBody, and writes --pr-body file via CLI", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-pr-meta-"));
    try {
      const bareOrigin = path.join(root, "origin.git");
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");

      initGitRepo(bareOrigin, { bare: true });
      initGitRepo(upstream);
      git(["remote", "add", "origin", bareOrigin], upstream);

      writeFile(
        path.join(upstream, "shared/chat/graft.source.json"),
        JSON.stringify({
          version: 1,
          peerDependencies: { "react-native-keyboard-controller": "^1.25.0" },
          nativeRebuild: true,
        }) + "\n",
      );
      writeFile(path.join(upstream, "shared/chat/index.ts"), "export const OldChat = 1;\n");
      git(["add", "-A"], upstream);
      git(["commit", "-m", "feat(chat): v1"], upstream);
      git(["push", "-u", "origin", "main"], upstream);

      initGitRepo(consumer);
      writeFile(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", dependencies: {} }) + "\n");
      git(["add", "-A"], consumer);
      git(["commit", "-m", "init consumer"], consumer);

      addMount(consumer, {
        name: "chat",
        repo: pathToFileURL(bareOrigin).href,
        from: "shared/chat",
        to: "src/vendor/chat",
        ref: "main",
      });

      // Advance upstream with 2 commits + new exports
      writeFile(
        path.join(upstream, "shared/chat/index.ts"),
        "export const OldChat = 1;\nexport function ChatFeedScrollView() {}\nexport function useSmoothChatFeedMotion() {}\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "feat(chat): add 120Hz ChatFeedScrollView"], upstream);
      writeFile(path.join(upstream, "shared/chat/motion.ts"), "export const SPRING_CONFIG = { damping: 20 };\n");
      git(["add", "-A"], upstream);
      git(["commit", "-m", "feat(chat): add SPRING_CONFIG motion helper"], upstream);
      git(["push", "origin", "main"], upstream);

      // Simulate unrelated dirty build artifact (like tsconfig.tsbuildinfo) in consumer repo
      writeFile(path.join(consumer, "apps/web/tsconfig.tsbuildinfo"), '{"dirty":true}\n');

      // Run CLI `graft reconcile --pr-body pr-body.md --json`
      const prBodyPath = path.join(consumer, "pr-body.md");
      const stdout = execFileSync(
        process.execPath,
        [BIN, "reconcile", "--pr-body", prBodyPath, "--json"],
        { cwd: consumer, encoding: "utf8", env: { ...process.env, GRAFT_ALLOW_FILE_REMOTE: "1" } },
      );
      const report = JSON.parse(stdout);

      assert.equal(report.ok, true);
      assert.equal(report.changedLocal, true);
      assert.equal(report.hasPeerDependencyIssues, true);
      assert.equal(report.requiresNativeRebuild, true);

      // stagedPaths strictly contains ONLY graft.json + changed mount.to (NEVER apps/web/tsconfig.tsbuildinfo!)
      assert.deepEqual(report.stagedPaths, ["graft.json", "src/vendor/chat"]);
      assert.equal(report.prTitle, "chore(graft): [DEPS REQUIRED] sync grafted sources");

      // Upstream changelog & export diff populated!
      const m = report.mounts[0];
      assert.equal(m.changelog.length, 2);
      assert.match(m.changelog[0].subject, /SPRING_CONFIG/);
      assert.match(m.changelog[1].subject, /ChatFeedScrollView/);
      assert.deepEqual(m.exportDiff.added, ["ChatFeedScrollView", "SPRING_CONFIG", "useSmoothChatFeedMotion"]);
      assert.deepEqual(m.exportDiff.removed, []);

      // PR body file written & contains changelog, export diff, install hint, and nativeRebuild notice
      assert.equal(fs.existsSync(prBodyPath), true);
      const body = fs.readFileSync(prBodyPath, "utf8");
      assert.match(body, /### Upstream Changelog/);
      assert.match(body, /add 120Hz ChatFeedScrollView/);
      assert.match(body, /### Public API \/ Exports Changed/);
      assert.match(body, /`ChatFeedScrollView`/);
      assert.match(body, /`SPRING_CONFIG`/);
      assert.match(body, /### Dependencies & Consumer Action Required/);
      assert.match(body, /pnpm add react-native-keyboard-controller@\^1\.25\.0/);
      assert.match(body, /nativeRebuild: true/);
      assert.equal(body.includes("\u2014"), false, "PR body must never contain em-dashes");

      // Also verify formatReconcilePrMarkdown directly
      const md = formatReconcilePrMarkdown(report);
      assert.equal(md.title, report.prTitle);
      assert.equal(md.body, body);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns changelog and exportDiff on pullMount directly", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-pull-meta-"));
    try {
      const bareOrigin = path.join(root, "origin.git");
      const upstream = path.join(root, "upstream");
      const consumer = path.join(root, "consumer");

      initGitRepo(bareOrigin, { bare: true });
      initGitRepo(upstream);
      git(["remote", "add", "origin", bareOrigin], upstream);
      writeFile(path.join(upstream, "lib/math.ts"), "export const add = (a: number, b: number) => a + b;\n");
      git(["add", "-A"], upstream);
      git(["commit", "-m", "init math"], upstream);
      git(["push", "-u", "origin", "main"], upstream);

      initGitRepo(consumer);
      addMount(consumer, {
        name: "math",
        repo: pathToFileURL(bareOrigin).href,
        from: "lib",
        to: "vendor/math",
        ref: "main",
      });

      writeFile(
        path.join(upstream, "lib/math.ts"),
        "export const add = (a: number, b: number) => a + b;\nexport const multiply = (a: number, b: number) => a * b;\n",
      );
      git(["add", "-A"], upstream);
      git(["commit", "-m", "feat(math): add multiply"], upstream);
      git(["push", "origin", "main"], upstream);

      const [res] = pullMount(consumer, "math");
      assert.equal(res.changelog?.length, 1);
      assert.equal(res.changelog?.[0].subject, "feat(math): add multiply");
      assert.deepEqual(res.exportDiff, { added: ["multiply"], removed: [] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("collapses unchanged in-sync mounts into a <details> block while surfacing active stats and errors", () => {
    const noopMount = (name: string) => ({
      name,
      repo: "acme/monorepo",
      from: `shared/${name}`,
      to: `vendor/${name}`,
      ref: "main",
      initialState: "in-sync" as const,
      finalState: "in-sync" as const,
      action: "noop" as const,
      reason: null,
      pull: null,
      push: null,
      conflicts: [],
      error: null,
    });

    const md = formatReconcilePrMarkdown({
      ok: true,
      exitCode: 0,
      mode: "both",
      dryRun: false,
      changedLocal: true,
      pushedUpstream: false,
      hasConflicts: false,
      hasErrors: false,
      mounts: [
        noopMount("alpha"),
        {
          name: "http",
          repo: "acme/monorepo",
          from: "shared/http",
          to: "vendor/http",
          ref: "main",
          initialState: "behind",
          finalState: "in-sync",
          action: "pulled",
          reason: null,
          pull: {
            name: "http",
            commit: "945521a7d2000000000000000000000000000000",
            previousCommit: "2381880000000000000000000000000000000000",
            resolvedVia: "remote-cache",
            sourceNote: null,
            updated: ["client.ts", "retry.ts"],
            merged: [],
            conflicts: [],
            keptLocal: [],
            removed: ["legacy.ts"],
          },
          push: null,
          conflicts: [],
          error: null,
        },
        noopMount("beta"),
        {
          name: "broken-mount",
          repo: "acme/monorepo",
          from: "shared/broken",
          to: "vendor/broken",
          ref: "main",
          initialState: "source-error",
          finalState: "source-error",
          action: "error",
          reason: null,
          pull: null,
          push: null,
          conflicts: [],
          error: "remote unreachable",
        },
      ],
      verification: null,
    });

    assert.match(md.body, /\*\*http\*\*: `behind` -> `pulled` \(final: `in-sync`\) \(`2381880\.\.945521a`, 2 updated, 1 removed\)/);
    assert.match(md.body, /\*\*broken-mount\*\*[\s\S]*Error: remote unreachable/);
    assert.match(md.body, /<details>\n<summary>2 unchanged mounts \(already in-sync\)<\/summary>\n\n- `alpha`\n- `beta`\n<\/details>/);
    assert.doesNotMatch(md.body, /\*\*alpha\*\*: `in-sync` -> `noop`/);
    assert.equal(md.body.includes("\u2014"), false);

    // All-unchanged report renders a concise single-line summary
    const allNoop = formatReconcilePrMarkdown({
      ok: true,
      exitCode: 0,
      mode: "both",
      dryRun: false,
      changedLocal: false,
      pushedUpstream: false,
      hasConflicts: false,
      hasErrors: false,
      mounts: [noopMount("alpha"), noopMount("beta")],
      verification: null,
    });
    assert.match(allNoop.body, /All 2 mounts already `in-sync`\./);
    assert.doesNotMatch(allNoop.body, /<details>/);
  });
});
