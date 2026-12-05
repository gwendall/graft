import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./files.mjs";

export const MANIFEST_FILENAME = "graft.json";

export function manifestPath(cwd) {
  return path.join(cwd, MANIFEST_FILENAME);
}

export function readManifest(cwd) {
  const fp = manifestPath(cwd);
  if (!fs.existsSync(fp)) {
    return { version: 1, mounts: {} };
  }
  const raw = fs.readFileSync(fp, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || typeof parsed.mounts !== "object") {
    throw new Error(`Invalid ${MANIFEST_FILENAME}: expected { version: 1, mounts: {} }`);
  }
  return {
    version: parsed.version ?? 1,
    mounts: parsed.mounts ?? {},
  };
}

export function writeManifest(cwd, manifest) {
  const sortedMounts = {};
  for (const name of Object.keys(manifest.mounts).sort()) {
    const m = manifest.mounts[name];
    const sortedFiles = {};
    if (m.files) {
      for (const f of Object.keys(m.files).sort()) {
        sortedFiles[f] = m.files[f];
      }
    }
    sortedMounts[name] = {
      repo: m.repo,
      ...(m.local ? { local: m.local } : {}),
      from: m.from,
      to: m.to,
      ref: m.ref ?? "main",
      ...(m.include ? { include: m.include } : {}),
      ...(m.exclude ? { exclude: m.exclude } : {}),
      header: m.header !== false,
      ...(m.commit ? { commit: m.commit } : {}),
      files: sortedFiles,
    };
  }
  const normalized = {
    version: manifest.version ?? 1,
    mounts: sortedMounts,
  };
  writeFileAtomic(manifestPath(cwd), `${JSON.stringify(normalized, null, 2)}\n`);
}
