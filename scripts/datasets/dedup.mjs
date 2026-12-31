/**
 * Duplicates by normalized content. Exact: the same text after case and whitespace are folded. Near: the Jaccard
 * similarity of their word 3-shingles is at least NEAR_DUPLICATE_SIMILARITY. The earliest sample is kept.
 */
export const NEAR_DUPLICATE_SIMILARITY = 0.9;

const normalize = (text) => text.toLowerCase().replace(/\s+/gu, ' ').trim();

function shingles(text) {
  const words = text.split(' ');
  return new Set(
    words.slice(0, Math.max(1, words.length - 2)).map((_, index) => words.slice(index, index + 3).join(' ')),
  );
}

function similarity(left, right) {
  let shared = 0;
  for (const item of left) if (right.has(item)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** `entries` in the order they should win, each with the `content` it is compared by. */
export function deduplicate(entries) {
  const kept = [];
  const dropped = [];
  for (const entry of entries) {
    const text = normalize(entry.content);
    const set = shingles(text);
    const same = kept.find((other) => other.text === text);
    const near = same ?? kept.find((other) => similarity(other.set, set) >= NEAR_DUPLICATE_SIMILARITY);
    if (near) dropped.push({ entry, reason: same ? 'exact-duplicate' : 'near-duplicate', of: near.entry });
    else kept.push({ entry, text, set });
  }
  return { kept: kept.map(({ entry }) => entry), dropped };
}
