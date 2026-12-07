/**
 * Whether two work-trace values are stored the same way. JSON semantics: a key holding `undefined` equals a missing
 * key. Strings compare by value, but the copies the trace reducers make share their strings with the original, so a
 * block full of long text compares in time proportional to its structure, not its text.
 */
export function sameStoredValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameStoredValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key of new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])) {
    if (!sameStoredValue(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}
