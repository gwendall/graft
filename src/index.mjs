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
  hasExpectedProvenanceHeader,
  hashCanonicalBuffer,
  hasConflictMarkers,
  commentStyleForFile,
} from "./provenance.mjs";
export { inspectCache, cleanCache, formatBytes } from "./cache.mjs";
export { walkFilteredFiles, matchesPatterns, globToRegExp } from "./files.mjs";
export {
  threeWayMerge,
  resolveSourceRepo,
  expandRepoCandidates,
  formatPrUrl,
  detectDefaultBranch,
  withCacheLock,
  withTempWorktree,
  readGitTreeSnapshot,
  isPartialClone,
} from "./git.mjs";
