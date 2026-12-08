#!/usr/bin/env node
/**
 * Builds deterministic, offline local bare Git fixtures in `/tmp/graft-demo`
 * mapped via a demo-scoped `HOME/.gitconfig` (`insteadOf https://github.com/`)
 * so VHS terminal recordings run real `graft` commands against `acme/design-system`
 * with zero network access and zero real GitHub traffic.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEMO_ROOT = "/tmp/graft-demo";
const DEMO_HOME = path.join(DEMO_ROOT, "home");
const DEMO_BIN = path.join(DEMO_ROOT, "bin");
const REMOTES = path.join(DEMO_ROOT, "remotes");
const UPSTREAM_BARE = path.join(REMOTES, "acme/design-system.git");
const UPSTREAM_WORK = path.join(DEMO_ROOT, "teammate-design-system");
const MOBILE_APP = path.join(DEMO_ROOT, "mobile-app");
const WEB_APP = path.join(DEMO_ROOT, "web-app");
const GRAFT_BIN = path.resolve(import.meta.dirname, "../../bin/graft.mjs");

function git(args, cwd, extraEnv = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: DEMO_HOME, ...extraEnv },
  }).trim();
}

function write(fp, content) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content, "utf8");
}

fs.rmSync(DEMO_ROOT, { recursive: true, force: true });
fs.mkdirSync(DEMO_HOME, { recursive: true });
fs.mkdirSync(DEMO_BIN, { recursive: true });
fs.mkdirSync(UPSTREAM_BARE, { recursive: true });
fs.mkdirSync(UPSTREAM_WORK, { recursive: true });
fs.mkdirSync(MOBILE_APP, { recursive: true });
fs.mkdirSync(WEB_APP, { recursive: true });

// Expose repo's bin/graft.mjs as `graft` on PATH for deterministic recordings
const wrapper = path.join(DEMO_BIN, "graft");
write(wrapper, `#!/usr/bin/env bash\nexec "${process.execPath}" "${GRAFT_BIN}" "$@"\n`);
fs.chmodSync(wrapper, 0o755);

// Isolated demo gitconfig: maps https://github.com/acme/... -> local bare repo seamlessly
write(
  path.join(DEMO_HOME, ".gitconfig"),
  `[user]
\tname = Alex Rivera
\temail = alex@acme.dev
[init]
\tdefaultBranch = main
[url "file://${REMOTES}/"]
\tinsteadOf = https://github.com/
[advice]
\tdetachedHead = false
`,
);

// Seed upstream bare remote `acme/design-system`
git(["init", "--bare", "-b", "main"], UPSTREAM_BARE);
git(["init", "-b", "main"], UPSTREAM_WORK);
git(["remote", "add", "origin", UPSTREAM_BARE], UPSTREAM_WORK);

write(
  path.join(UPSTREAM_WORK, "packages/ui/src/Button.tsx"),
  `export interface ButtonProps {
  label: string;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
}

export function Button({ label, size = "md", disabled = false }: ButtonProps) {
  const padding = size === "lg" ? 16 : 12;
  return { label, padding, disabled, rounded: false };
}
`,
);

write(
  path.join(UPSTREAM_WORK, "packages/ui/src/theme.ts"),
  `export const theme = {
  brand: "acme-slate",
  radius: 8,
  spacing: 4,
};
`,
);

write(
  path.join(UPSTREAM_WORK, "packages/ui/src/Button.test.tsx"),
  `// Excluded from consumer sync by --exclude "**/*.test.*"\n`,
);

git(["add", "-A"], UPSTREAM_WORK);
git(["commit", "-m", "feat(ui): initial Button & theme"], UPSTREAM_WORK);
git(["push", "-u", "origin", "main"], UPSTREAM_WORK);

// Seed consumer 1: mobile-app (for demo-workflow.gif)
git(["init", "-b", "main"], MOBILE_APP);
write(path.join(MOBILE_APP, "package.json"), JSON.stringify({ name: "mobile-app", private: true }, null, 2) + "\n");
git(["add", "-A"], MOBILE_APP);
git(["commit", "-m", "init mobile-app"], MOBILE_APP);

// Seed consumer 2: web-app (for demo-reconcile.gif, with a real verification test)
git(["init", "-b", "main"], WEB_APP);
write(path.join(WEB_APP, "package.json"), JSON.stringify({ name: "web-app", private: true }, null, 2) + "\n");
write(
  path.join(WEB_APP, "verify.mjs"),
  `import fs from "node:fs";
const src = fs.readFileSync("src/vendor/ui-kit/Button.tsx", "utf8");
if (src.includes("BROKEN_TOKEN")) {
  console.error("FAIL: Button.tsx contains BROKEN_TOKEN");
  process.exit(1);
}
console.log("PASS: Button.tsx verified (all checks green)");
`,
);
git(["add", "-A"], WEB_APP);
git(["commit", "-m", "init web-app"], WEB_APP);

// Helper scripts invoked silently (or cleanly) inside VHS recordings
write(
  path.join(DEMO_ROOT, "step-diverge.mjs"),
  `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const HOME = ${JSON.stringify(DEMO_HOME)};
const UP = ${JSON.stringify(UPSTREAM_WORK)};
const APP = ${JSON.stringify(MOBILE_APP)};

// 1. Consumer edits Button.tsx (line 7: default size "lg") + intentionally forks theme.ts
const cBtn = path.join(APP, "src/vendor/ui-kit/Button.tsx");
fs.writeFileSync(cBtn, fs.readFileSync(cBtn, "utf8").replace('size = "md"', 'size = "lg"'));
const cTheme = path.join(APP, "src/vendor/ui-kit/theme.ts");
fs.writeFileSync(cTheme, fs.readFileSync(cTheme, "utf8").replace('acme-slate', 'mobile-indigo'));

// 2. Upstream teammate pushes an independent change to Button.tsx (line 9: rounded: true)
const uBtn = path.join(UP, "packages/ui/src/Button.tsx");
fs.writeFileSync(uBtn, fs.readFileSync(uBtn, "utf8").replace("rounded: false", "rounded: true"));
execFileSync("git", ["add", "-A"], { cwd: UP, stdio: "ignore", env: { ...process.env, HOME } });
execFileSync("git", ["commit", "-m", "feat(ui): enable rounded buttons"], { cwd: UP, stdio: "ignore", env: { ...process.env, HOME } });
execFileSync("git", ["push", "origin", "main"], { cwd: UP, stdio: "ignore", env: { ...process.env, HOME } });
`,
);

// Helper script for demo-reconcile.gif: seeds web-app mount, introduces a failing edit, then fixes it
write(
  path.join(DEMO_ROOT, "step-reconcile-seed.mjs"),
  `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const HOME = ${JSON.stringify(DEMO_HOME)};
const CACHE = path.join(${JSON.stringify(DEMO_ROOT)}, "cache-reconcile");
const WEB = ${JSON.stringify(WEB_APP)};
const UP = ${JSON.stringify(UPSTREAM_WORK)};
const BIN = ${JSON.stringify(GRAFT_BIN)};

// Initial add in web-app
execFileSync(process.execPath, [BIN, "add", "ui-kit", "--repo", "acme/design-system", "--from", "packages/ui/src", "--to", "src/vendor/ui-kit", "--exclude", "**/*.test.*", "--fork", "theme.ts"], {
  cwd: WEB,
  env: { ...process.env, HOME, GRAFT_CACHE_DIR: CACHE },
});

// Introduce a broken consumer edit in Button.tsx
const wBtn = path.join(WEB, "src/vendor/ui-kit/Button.tsx");
fs.writeFileSync(wBtn, fs.readFileSync(wBtn, "utf8").replace('size = "md"', 'size = "BROKEN_TOKEN"'));

// Upstream also advances another line of Button.tsx (creates a diverged state!)
const uBtn = path.join(UP, "packages/ui/src/Button.tsx");
fs.writeFileSync(uBtn, fs.readFileSync(uBtn, "utf8").replace("rounded: false", "rounded: true"));
execFileSync("git", ["add", "-A"], { cwd: UP, env: { ...process.env, HOME } });
execFileSync("git", ["commit", "-m", "feat(ui): enable rounded buttons"], { cwd: UP, env: { ...process.env, HOME } });
execFileSync("git", ["push", "origin", "main"], { cwd: UP, env: { ...process.env, HOME } });
`,
);

write(
  path.join(DEMO_ROOT, "step-reconcile-fix.mjs"),
  `import fs from "node:fs";
import path from "node:path";
const wBtn = path.join(${JSON.stringify(WEB_APP)}, "src/vendor/ui-kit/Button.tsx");
fs.writeFileSync(wBtn, fs.readFileSync(wBtn, "utf8").replace("BROKEN_TOKEN", "lg"));
`,
);

console.log("Demo fixtures ready in", DEMO_ROOT);
