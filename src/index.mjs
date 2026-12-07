export { addMount, removeMount, pullMount, pushMount, checkMounts, doctorMounts } from "./engine.mjs";
export { reconcileMounts } from "./reconcile.mjs";
export { watchMounts } from "./watch.mjs";
export {
  linkRepo,
  unlinkRepo,
  listLinks,
  normalizeRepoKey,
  resolveLocalLink,
  LOCAL_LINKS_FILENAME,
} from "./links.mjs";
export { readManifest, writeManifest, findProjectRoot, MANIFEST_FILENAME } from "./manifest.mjs";
export {
  stampProvenanceHeader,
  stripProvenanceHeader,
  hashCanonicalBuffer,
  hasConflictMarkers,
  commentStyleForFile,
} from "./provenance.mjs";
export { walkFilteredFiles, matchesPatterns, globToRegExp } from "./files.mjs";
export {
  threeWayMerge,
  resolveSourceRepo,
  expandRepoCandidates,
  detectDefaultBranch,
  withCacheLock,
  withTempWorktree,
} from "./git.mjs";
