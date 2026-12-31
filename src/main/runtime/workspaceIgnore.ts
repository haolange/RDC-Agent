/** Directories the workspace file tools and the project index never descend into: dependencies, VCS data and output. */
export const WORKSPACE_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'out',
  'release',
  'dist',
  '.qoder',
  '.tmp',
  'test-results',
  '.codex',
]);
