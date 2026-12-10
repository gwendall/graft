import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const siteRoot = resolve(here, "..");
const repoRoot = resolve(siteRoot, "..");
const pubDir = resolve(siteRoot, "public");
const mediaDir = resolve(pubDir, "media");

mkdirSync(pubDir, { recursive: true });
mkdirSync(mediaDir, { recursive: true });

const rootCopies: ReadonlyArray<readonly [string, string]> = [
  ["llms.txt", "llms.txt"],
  ["SKILL.md", "skill.md"],
  ["AGENTS.md", "agents.md"],
];

for (const [srcName, dstName] of rootCopies) {
  const src = resolve(repoRoot, srcName);
  const dst = resolve(pubDir, dstName);
  if (existsSync(src)) {
    copyFileSync(src, dst);
  }
}

const mediaCopies = ["demo-workflow.gif", "demo-reconcile.gif"];
for (const name of mediaCopies) {
  const src = resolve(repoRoot, "docs", "assets", name);
  const dst = resolve(mediaDir, name);
  if (existsSync(src)) {
    copyFileSync(src, dst);
  }
}

console.log("graft-site sync: copied llms.txt, skill.md, agents.md & demo GIFs into public/");
