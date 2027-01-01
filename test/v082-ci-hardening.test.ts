import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  appendSyncStateComment,
  auditWorkflows,
  buildCiSyncTargets,
  computeCiConfigHash,
  computeMountsTreeHash,
  evaluateOpenPrSkip,
  fixDoctorIssues,
  formatReconcilePrMarkdown,
  hasManualBranchEdits,
  initCiWorkflow,
  manifestsMatchOpenCleanPr,
  parseSyncStateComment,
  stripSyncStateComment,
} from "../src/index.js";
import type { CiSyncStateV1, GraftManifest } from "../src/index.js";

function findRepoRoot(): string {
  let dir = import.meta.dirname;
  while (!fs.existsSync(path.join(dir, "action.yml")) && path.dirname(dir) !== dir) {
    dir = path.dirname(dir);
  }
  return dir;
}

const REPO_ROOT = findRepoRoot();
const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const SHA_C = "3".repeat(40);
const SHA_D = "4".repeat(40);
const TREE_1 = "a".repeat(40);
const TREE_2 = "b".repeat(40);

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeBaseState(overrides: Partial<CiSyncStateV1> = {}): CiSyncStateV1 {
  return {
    v: 1,
    exitCode: 2,
    mode: "both",
    mountFilter: "",
    configHash: computeCiConfigHash({ verify: "pnpm check", postSyncCommand: "", extraStagePaths: "" }),
    baseSha: SHA_A,
    mountsTreeHash: "0123456789abcdef",
    headTree: TREE_1,
    hasPeerDepIssues: false,
    targets: {
      "kami-sdk": { state: "diverged", upstreamCommit: SHA_B },
    },
    ...overrides,
  };
}

describe("v0.8.2 CI state fingerprint, manual-edit protection, setup-node cache & Upstream Notes", () => {
  it("round-trips graft-sync-state:v1 comments and fails closed on corrupt or injected payloads", () => {
    const state = makeBaseState();
    const body = appendSyncStateComment("Automated reconciliation.\n\n- **kami-sdk**: conflict", state);
    assert.match(body, /<!-- graft-sync-state:v1 \{.*\} -->/);

    const parsed = parseSyncStateComment(body);
    assert.deepEqual(parsed, state);

    // Re-appending replaces rather than duplicating the marker
    const updated = appendSyncStateComment(body, { ...state, headTree: TREE_2 });
    const matches = updated.match(/graft-sync-state:v1/g) ?? [];
    assert.equal(matches.length, 1);
    assert.equal(parseSyncStateComment(updated)?.headTree, TREE_2);
    assert.equal(stripSyncStateComment(updated), "Automated reconciliation.\n\n- **kami-sdk**: conflict");

    // Malformed / schema-invalid / spoofed payloads fail closed to null
    assert.equal(parseSyncStateComment(""), null);
    assert.equal(parseSyncStateComment(null), null);
    assert.equal(parseSyncStateComment("<!-- graft-sync-state:v1 {not json} -->"), null);
    assert.equal(parseSyncStateComment('<!-- graft-sync-state:v1 {"v":2} -->'), null);
    assert.equal(
      parseSyncStateComment(
        `<!-- graft-sync-state:v1 ${JSON.stringify({ ...state, headTree: "not-a-sha" })} -->`,
      ),
      null,
    );
    assert.equal(
      parseSyncStateComment(
        `<!-- graft-sync-state:v1 ${JSON.stringify({ ...state, exitCode: 1 })} -->`,
      ),
      null,
    );
    assert.equal(
      parseSyncStateComment(
        `<!-- graft-sync-state:v1 ${JSON.stringify({
          ...state,
          targets: { foo: { state: "local-edits", upstreamCommit: SHA_B } },
        })} -->`,
      ),
      null,
    );
  });

  it("stress-tests evaluateOpenPrSkip across all 10 adversarial scenarios", () => {
    const cfgHash = computeCiConfigHash({ verify: "pnpm check", postSyncCommand: "", extraStagePaths: "" });
    const altCfgHash = computeCiConfigHash({ verify: "pnpm test", postSyncCommand: "", extraStagePaths: "" });

    // 1. [CONFLICT] draft PR skips on schedule/dispatch when mount trees & upstream commits are unchanged
    const conflictState = makeBaseState({ exitCode: 2, configHash: cfgHash });
    const conflictBody = appendSyncStateComment("Conflict PR", conflictState);
    const r1 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_C, // unrelated commit landed on main, baseSha moved, mountsTreeHash unchanged!
      mountsTreeHash: conflictState.mountsTreeHash,
      reports: [{ name: "kami-sdk", state: "diverged", to: "vendor/kami", upstreamCommit: SHA_B }],
      pr: { number: 414, url: "https://example/414", draft: true, mergeableState: "clean", body: conflictBody },
      remoteTree: TREE_1,
    });
    assert.equal(r1.action, "skip");
    assert.equal(r1.reason, "draft-state-unchanged");
    assert.equal(r1.tryAutoMerge, false);

    // 2. [CONFLICT] draft PR re-runs when mountsTreeHash changes (graft.json or conflicted mount edited on main)
    const r2 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_C,
      mountsTreeHash: "fedcba9876543210",
      reports: [{ name: "kami-sdk", state: "diverged", to: "vendor/kami", upstreamCommit: SHA_B }],
      pr: { number: 414, url: "https://example/414", draft: true, mergeableState: "clean", body: conflictBody },
      remoteTree: TREE_1,
    });
    assert.equal(r2.action, "proceed");

    // 3. [CONFLICT] draft PR re-runs when another mount has local-edits (never block upstream push!)
    const r3 = evaluateOpenPrSkip({
      eventName: "push",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_A,
      mountsTreeHash: conflictState.mountsTreeHash,
      reports: [
        { name: "kami-sdk", state: "diverged", to: "vendor/kami", upstreamCommit: SHA_B },
        { name: "chat", state: "local-edits", to: "vendor/chat", upstreamCommit: SHA_C },
      ],
      pr: { number: 414, url: "https://example/414", draft: true, mergeableState: "clean", body: conflictBody },
      remoteTree: TREE_1,
    });
    assert.equal(r3.action, "proceed");

    // 4. [VERIFY FAILED] draft PR skips when BOTH baseSha and upstreamCommits are unchanged
    const verifyState = makeBaseState({
      exitCode: 3,
      configHash: cfgHash,
      targets: { sdk: { state: "behind", upstreamCommit: SHA_B } },
    });
    const verifyBody = appendSyncStateComment("Verify failed PR", verifyState);
    const r4 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_A,
      mountsTreeHash: verifyState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 47, url: "https://example/47", draft: true, mergeableState: "clean", body: verifyBody },
      remoteTree: TREE_1,
    });
    assert.equal(r4.action, "skip");
    assert.equal(r4.reason, "draft-state-unchanged");

    // 5. [VERIFY FAILED] draft PR MUST re-run when baseSha moves on main (consumer test fix!)
    const r5 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_D,
      mountsTreeHash: verifyState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 47, url: "https://example/47", draft: true, mergeableState: "clean", body: verifyBody },
      remoteTree: TREE_1,
    });
    assert.equal(r5.action, "proceed");

    // 6. [VERIFY FAILED] re-runs when verify command changes (configHash mismatch)
    const r6 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: altCfgHash,
      baseSha: SHA_A,
      mountsTreeHash: verifyState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 47, url: "https://example/47", draft: true, mergeableState: "clean", body: verifyBody },
      remoteTree: TREE_1,
    });
    assert.equal(r6.action, "proceed");

    // 7. Manual workflow_dispatch forces retry even on unchanged [VERIFY FAILED] PR
    const r7 = evaluateOpenPrSkip({
      eventName: "workflow_dispatch",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_A,
      mountsTreeHash: verifyState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 47, url: "https://example/47", draft: true, mergeableState: "clean", body: verifyBody },
      remoteTree: TREE_1,
    });
    assert.equal(r7.action, "proceed");

    // 8. CRITICAL: Manual commits pushed onto PR branch (remoteTree !== headTree) are ALWAYS protected (even on workflow_dispatch!)
    const r8 = evaluateOpenPrSkip({
      eventName: "workflow_dispatch",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_D,
      mountsTreeHash: "fedcba9876543210",
      reports: [{ name: "kami-sdk", state: "diverged", to: "vendor/kami", upstreamCommit: SHA_C }],
      pr: { number: 414, url: "https://example/414", draft: true, mergeableState: "clean", body: conflictBody },
      remoteTree: TREE_2,
    });
    assert.equal(r8.action, "skip");
    assert.equal(r8.reason, "manual-branch-edits");
    assert.equal(r8.tryAutoMerge, false);
    assert.equal(hasManualBranchEdits(conflictBody, TREE_2), true);
    assert.equal(hasManualBranchEdits(conflictBody, TREE_1), false);
    assert.equal(hasManualBranchEdits("legacy PR without marker", TREE_2), false);

    // 9. Clean non-draft PR skips & tries auto-merge even when unrelated commits land on main (as long as not dirty and manifest matches)
    const cleanState = makeBaseState({
      exitCode: 0,
      configHash: cfgHash,
      targets: { sdk: { state: "behind", upstreamCommit: SHA_B } },
    });
    const cleanBody = appendSyncStateComment("Clean sync PR", cleanState);
    const r9 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_D,
      mountsTreeHash: "fedcba9876543210",
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 383, url: "https://example/383", draft: false, mergeableState: "clean", body: cleanBody },
      remoteTree: TREE_1,
      legacyManifestMatches: true,
    });
    assert.equal(r9.action, "skip");
    assert.equal(r9.reason, "clean-pr-up-to-date");
    assert.equal(r9.tryAutoMerge, true);

    // 10. Clean PR re-runs if manifest exclude/forked/mode changed on main (legacyManifestMatches === false) or if dirty
    const r10 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_D,
      mountsTreeHash: cleanState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 383, url: "https://example/383", draft: false, mergeableState: "clean", body: cleanBody },
      remoteTree: TREE_1,
      legacyManifestMatches: false,
    });
    assert.equal(r10.action, "proceed");

    // 11. Legacy draft PR (no marker) proceeds once so it gets stamped
    const r11 = evaluateOpenPrSkip({
      eventName: "schedule",
      mode: "both",
      mountFilter: "",
      configHash: cfgHash,
      baseSha: SHA_A,
      mountsTreeHash: cleanState.mountsTreeHash,
      reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
      pr: { number: 99, url: "https://example/99", draft: true, mergeableState: "clean", body: "old PR body" },
      remoteTree: TREE_1,
    });
    assert.equal(r11.action, "proceed");

    // 12. [DEPS REQUIRED] draft PR re-runs when baseSha advances (e.g. user committed pnpm add to package.json)
    const depsState = makeBaseState({
      exitCode: 0,
      hasPeerDepIssues: true,
      configHash: cfgHash,
      targets: { sdk: { state: "behind", upstreamCommit: SHA_B } },
    });
    const depsBody = appendSyncStateComment("Deps required PR", depsState);
    assert.equal(
      evaluateOpenPrSkip({
        eventName: "schedule",
        mode: "both",
        mountFilter: "",
        configHash: cfgHash,
        baseSha: SHA_A,
        mountsTreeHash: depsState.mountsTreeHash,
        reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
        pr: { number: 55, url: "https://example/55", draft: true, mergeableState: "clean", body: depsBody },
        remoteTree: TREE_1,
      }).action,
      "skip",
    );
    assert.equal(
      evaluateOpenPrSkip({
        eventName: "schedule",
        mode: "both",
        mountFilter: "",
        configHash: cfgHash,
        baseSha: SHA_D,
        mountsTreeHash: depsState.mountsTreeHash,
        reports: [{ name: "sdk", state: "behind", to: "vendor/sdk", upstreamCommit: SHA_B }],
        pr: { number: 55, url: "https://example/55", draft: true, mergeableState: "clean", body: depsBody },
        remoteTree: TREE_1,
      }).action,
      "proceed",
    );
  });

  it("computes mountsTreeHash deterministically and validates manifest config equality", () => {
    const oids: Record<string, string> = {
      "HEAD:graft.json": SHA_A,
      "HEAD:vendor/a": SHA_B,
      "HEAD:vendor/b": SHA_C,
    };
    const h1 = computeMountsTreeHash("/tmp", ["vendor/b", "vendor/a"], (s) => oids[s] ?? null);
    const h2 = computeMountsTreeHash("/tmp", ["vendor/a/", "vendor/b"], (s) => oids[s] ?? null);
    assert.equal(h1, h2);
    const h3 = computeMountsTreeHash("/tmp", ["vendor/a", "vendor/b"], (s) =>
      s === "HEAD:graft.json" ? SHA_D : (oids[s] ?? null),
    );
    assert.notEqual(h1, h3);

    const targets = buildCiSyncTargets(
      [
        { name: "b", state: "behind", upstreamCommit: SHA_B },
        { name: "a", state: "in-sync", upstreamCommit: SHA_A },
        { name: "c", state: "diverged", upstreamCommit: SHA_C },
      ],
      { c: SHA_D },
    );
    assert.deepEqual(targets, {
      b: { state: "behind", upstreamCommit: SHA_B },
      c: { state: "diverged", upstreamCommit: SHA_D },
    });

    const baseManifest: GraftManifest = {
      version: 1,
      mounts: {
        sdk: {
          repo: "acme/repo",
          from: "pkg/sdk",
          to: "vendor/sdk",
          ref: "main",
          commit: SHA_A,
          header: true,
          exclude: ["b.ts", "a.ts"],
          forked: ["theme.ts"],
          files: {},
        },
      },
    };
    const prManifest: GraftManifest = {
      version: 1,
      mounts: {
        sdk: {
          ...baseManifest.mounts.sdk,
          commit: SHA_B,
          exclude: ["a.ts", "b.ts"],
        },
      },
    };
    assert.equal(
      manifestsMatchOpenCleanPr(prManifest, baseManifest, [
        { name: "sdk", state: "behind", upstreamCommit: SHA_B },
      ]),
      true,
    );
    // Changing exclude on main invalidates clean PR match
    const changedExclude: GraftManifest = {
      version: 1,
      mounts: { sdk: { ...baseManifest.mounts.sdk, exclude: ["a.ts"] } },
    };
    assert.equal(
      manifestsMatchOpenCleanPr(prManifest, changedExclude, [
        { name: "sdk", state: "behind", upstreamCommit: SHA_B },
      ]),
      false,
    );
  });

  it("detects and fixes setup-node cache hazards scoped per job without corrupting YAML", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graft-v082-wf-"));
    try {
      // 1. Multi-job workflow: reconcile job has cache: pnpm (HAZARD), separate build job has cache: pnpm + pnpm install (SAFE)
      writeFile(
        path.join(root, ".github/workflows/graft-reconcile.yml"),
        [
          "name: Graft Reconcile",
          "on: [workflow_dispatch]",
          "jobs:",
          "  reconcile:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/checkout@v5",
          "      - uses: pnpm/action-setup@v5",
          "      - name: Setup Node",
          "        uses: actions/setup-node@v5",
          "        with:",
          "          node-version: 22",
          "          cache: pnpm",
          "          cache-dependency-path: |",
          "            pnpm-lock.yaml",
          "      - uses: gwendall/graft@v0",
          "        with:",
          "          install-command: pnpm install --frozen-lockfile",
          "  separate_build:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/checkout@v5",
          "      - uses: actions/setup-node@v5",
          "        with:",
          "          node-version: 22",
          "          cache: pnpm",
          "      - run: pnpm install --frozen-lockfile",
          "",
        ].join("\n"),
      );

      // 2. Workflow where `with:` ONLY contains `cache: npm` (SHA-pinned setup-node) -> removing cache MUST remove empty `with:`
      writeFile(
        path.join(root, ".github/workflows/graft-npm.yml"),
        [
          "name: Graft NPM",
          "on: [workflow_dispatch]",
          "jobs:",
          "  sync:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/checkout@v5",
          "      - uses: actions/setup-node@1111111111111111111111111111111111111111 # v5",
          "        with:",
          '          cache: "npm"',
          "      - uses: gwendall/graft@v0",
          "",
        ].join("\r\n"),
      );

      // 3. Safe workflow: cache: false OR unconditional pnpm install before graft -> ZERO hazards
      writeFile(
        path.join(root, ".github/workflows/graft-safe.yml"),
        [
          "name: Graft Safe",
          "on: [workflow_dispatch]",
          "jobs:",
          "  sync_false:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/setup-node@v5",
          "        with:",
          "          node-version: 22",
          "          cache: false",
          "      - uses: gwendall/graft@v0",
          "  sync_unconditional:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/setup-node@v5",
          "        with:",
          "          node-version: 22",
          "          cache: pnpm",
          "      - run: pnpm install --frozen-lockfile",
          "      - uses: gwendall/graft@v0",
          "",
        ].join("\n"),
      );

      const audit = auditWorkflows(root, { currentVersion: "0.8.2" });
      const cacheFindings = audit.findings.filter((f) => f.code === "setup-node-cache-with-conditional-install");
      assert.equal(cacheFindings.length, 2);
      assert.deepEqual(
        cacheFindings.map((f) => f.file).sort(),
        [".github/workflows/graft-npm.yml", ".github/workflows/graft-reconcile.yml"],
      );
      assert.equal(cacheFindings.every((f) => f.fixable), true);

      // Fix applies cleanly to both hazard files while keeping separate_build job and graft-safe.yml intact
      const fixRes = fixDoctorIssues(root, { currentVersion: "0.8.2" });
      assert.equal(fixRes.ok, true);
      const removedActions = fixRes.actions.filter((a) => a.kind === "remove-setup-node-cache");
      assert.equal(removedActions.length, 2);

      const fixedReconcile = fs.readFileSync(path.join(root, ".github/workflows/graft-reconcile.yml"), "utf8");
      assert.doesNotMatch(fixedReconcile.split("separate_build:")[0], /cache:|cache-dependency-path:|pnpm-lock\.yaml/);
      assert.match(fixedReconcile.split("separate_build:")[0], /node-version: 22/);
      // separate_build job must remain untouched!
      assert.match(fixedReconcile.split("separate_build:")[1], /cache: pnpm/);

      const fixedNpm = fs.readFileSync(path.join(root, ".github/workflows/graft-npm.yml"), "utf8");
      assert.match(fixedNpm, /actions\/setup-node@1111111111111111111111111111111111111111 # v5/);
      assert.doesNotMatch(fixedNpm, /with:/);
      assert.doesNotMatch(fixedNpm, /cache:/);
      assert.equal(fixedNpm.includes("\r\n"), true, "preserves CRLF line endings");

      // Post-fix audit must report 0 setup-node cache hazards
      const after = auditWorkflows(root, { currentVersion: "0.8.2" });
      assert.equal(
        after.findings.filter((f) => f.code === "setup-node-cache-with-conditional-install").length,
        0,
      );

      // initCiWorkflow must never emit setup-node cache: pnpm or cache: npm
      writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFile(path.join(root, "package.json"), JSON.stringify({ name: "app", scripts: { check: "tsc" } }) + "\n");
      const gen = initCiWorkflow(root, { dryRun: true });
      assert.doesNotMatch(gen.content, /cache:\s*["']?(?:pnpm|npm|yarn)/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("separates informational sourceNotes into ### Upstream Notes instead of Dependencies & Consumer Action Required", () => {
    const notesOnly = formatReconcilePrMarkdown({
      ok: true,
      exitCode: 0,
      mode: "both",
      dryRun: false,
      changedLocal: true,
      pushedUpstream: false,
      hasConflicts: false,
      hasErrors: false,
      mounts: [
        {
          name: "conversation-core",
          repo: "acme/monorepo",
          from: "shared/conversation/core",
          to: "vendor/conversation-core",
          ref: "main",
          initialState: "behind",
          finalState: "in-sync",
          action: "pulled",
          reason: null,
          pull: null,
          push: null,
          conflicts: [],
          error: null,
          sourceNotes: "Zero-dependency TypeScript core.\nSafe for OTA updates.",
        },
        {
          name: "blank-note",
          repo: "acme/monorepo",
          from: "shared/blank",
          to: "vendor/blank",
          ref: "main",
          initialState: "behind",
          finalState: "in-sync",
          action: "pulled",
          reason: null,
          pull: null,
          push: null,
          conflicts: [],
          error: null,
          sourceNotes: "   ",
        },
      ],
      verification: null,
    });

    assert.doesNotMatch(notesOnly.body, /### Dependencies & Consumer Action Required/);
    assert.match(notesOnly.body, /### Upstream Notes/);
    const notesSection = notesOnly.body.split("### Upstream Notes")[1] ?? "";
    assert.match(notesSection, /- \*\*conversation-core\*\*: Zero-dependency TypeScript core\. Safe for OTA updates\./);
    assert.doesNotMatch(notesSection, /blank-note/);

    // Combined: missing peerDependency + sourceNotes render in their separate sections without duplication
    const combined = formatReconcilePrMarkdown({
      ok: true,
      exitCode: 0,
      mode: "pull",
      dryRun: false,
      changedLocal: true,
      pushedUpstream: false,
      hasConflicts: false,
      hasErrors: false,
      hasPeerDependencyIssues: true,
      mounts: [
        {
          name: "conversation-native",
          repo: "acme/monorepo",
          from: "shared/conversation/native",
          to: "vendor/conversation-native",
          ref: "main",
          initialState: "behind",
          finalState: "in-sync",
          action: "pulled",
          reason: null,
          pull: null,
          push: null,
          conflicts: [],
          error: null,
          peerDependencies: [
            { name: "zod", required: "^3.22.0", installed: null, status: "missing", packageJson: "package.json" },
          ],
          sourceNotes: "Pure-JS updates ship via OTA.",
        },
      ],
      verification: null,
    });

    assert.match(combined.body, /### Dependencies & Consumer Action Required/);
    assert.match(combined.body, /peerDependency `zod`/);
    assert.match(combined.body, /### Upstream Notes\n- \*\*conversation-native\*\*: Pure-JS updates ship via OTA\./);
    assert.doesNotMatch(combined.body, /upstream note:/);
  });

  it("validates every inline node script inside action.yml parses cleanly with zero bash-quote breaks", () => {
    const yml = fs.readFileSync(path.join(REPO_ROOT, "action.yml"), "utf8");
    const blockRe = /node(?:\s+--input-type=module)?\s+-e\s+'([\s\S]*?)'\s*(?:\n|$)/g;
    const matches = [...yml.matchAll(blockRe)];
    assert.ok(matches.length >= 5, `expected at least 5 inline node blocks in action.yml, found ${matches.length}`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "graft-action-syntax-"));
    try {
      for (let i = 0; i < matches.length; i++) {
        const isEsm = matches[i][0].includes("--input-type=module");
        const code = matches[i][1];
        const tmpFile = path.join(tmpDir, `block-${i}.${isEsm ? "mjs" : "cjs"}`);
        fs.writeFileSync(tmpFile, code, "utf8");
        execFileSync("node", ["--check", tmpFile], { stdio: "pipe" });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert.match(yml, /ci-state\.js/);
    assert.match(yml, /hasManualBranchEdits/);
    assert.match(yml, /evaluateOpenPrSkip/);
    assert.match(yml, /appendSyncStateComment/);
  });
});
