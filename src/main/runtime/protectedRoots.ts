/** Path comparison shared by the read boundary and by readers, such as a worker, that only receive its roots. */

import path from 'node:path';

export const normalizeForComparison = (target: string): string =>
  path.resolve(target).replace(/\\/g, '/').toLowerCase();

export const isWithinComparable = (target: string, root: string): boolean =>
  target === root || target.startsWith(`${root}/`);

/** Whether a path, already in its realpath spelling, is one of the roots or inside one. */
export function readProtectionFor(roots: readonly string[]): (resolvedTarget: string) => boolean {
  return (resolvedTarget) => {
    const resolved = normalizeForComparison(resolvedTarget);
    return roots.some((root) => isWithinComparable(resolved, root));
  };
}
