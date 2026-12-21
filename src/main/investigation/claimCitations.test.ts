import { describe, expect, it } from 'vitest';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  hypothesisClaim,
  seedNote,
  writeDraft,
} from '../testing/investigationTestFixtures';
import type { ClaimCitation } from '@shared/types/renderdocInvestigation';

/** A tool result whose text block holds a five-line listing. */
async function citingHarness() {
  const { resolver, service, sessionId } = createInvestigationHarness();
  const listing = resolver.write(
    sessionId,
    'session://tool-outputs/ir.json',
    JSON.stringify({ body: 'alpha\nbeta\ngamma\ndelta\nepsilon' }),
  );
  await writeDraft(service, 'world_state', baselineWorld('base'));
  await writeDraft(service, 'evidence', evidenceOf('base', listing));
  const write = async (citation: ClaimCitation) =>
    await writeDraft(service, 'claim', { ...hypothesisClaim('base'), evidenceIds: ['ev-1'], citations: [citation] });
  return { resolver, listing, write };
}

describe('claim citations', () => {
  it('echoes the first and last cited line of the view the pointer selects', async () => {
    const { listing, write } = await citingHarness();
    const written = await write({ uri: listing.uri, textPointer: '/body', lineStart: 2, lineEnd: 4 });
    expect(written.echo).toEqual([
      { path: 'claim-hyp/citations/0', label: 'lines 2-4', value: '"beta" … "delta"', source: listing.uri },
    ]);
  });

  it('refuses lines the artifact does not have and an artifact none of the cited evidence holds', async () => {
    const { resolver, listing, write } = await citingHarness();
    await expect(
      async () => await write({ uri: listing.uri, textPointer: '/body', lineStart: 4, lineEnd: 9 }),
    ).rejects.toThrow(/has 5 lines/);
    const other = seedNote(resolver);
    await expect(async () => await write({ uri: other.uri, lineStart: 1, lineEnd: 1 })).rejects.toThrow(
      /not in artifactRefs/,
    );
  });
});
