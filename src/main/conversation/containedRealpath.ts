import fs from 'fs';
import path from 'path';

export type ContainedRealpath = { path: string; root: string } | { refused: 'missing' | 'outside' };

/**
 * The real path of a file and of the root it must stay under, after every symlink and junction on the way is
 * followed: a file that is missing, or whose real location lands outside the root's real location, is refused.
 */
export function containedRealpath(candidate: string, root: string): ContainedRealpath {
  if (!fs.existsSync(candidate)) return { refused: 'missing' };
  const realRoot = fs.realpathSync.native(root);
  const real = fs.realpathSync.native(candidate);
  const relative = path.relative(realRoot, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return { refused: 'outside' };
  return { path: real, root: realRoot };
}
