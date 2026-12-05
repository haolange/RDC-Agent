import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REVIEW_MATERIALS } from './reviewMaterials';

const skepticReview = readFileSync('resources/agent-runtime/skills/skeptic-review/SKILL.md', 'utf8');

describe('review materials', () => {
  it.each(Object.entries(REVIEW_MATERIALS))('names the %s materials in the words skeptic-review checks', (_, kind) => {
    expect(skepticReview).toContain(kind.method);
    for (const material of kind.materials) expect(skepticReview).toContain(material);
  });
});
