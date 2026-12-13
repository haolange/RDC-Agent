import { describe, expect, it } from 'vitest';
import { delegatedContentReads, grantDelegatedArtifactAccess } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { hashesEqual } from '../../investigation/investigationHash';
import {
  baselineWorld,
  createInvestigationHarness,
  hypothesisClaim,
  recordedExperiment,
  writeDraft,
} from '../../testing/investigationTestFixtures';
import { preloadReviewMaterial, REVIEW_PRELOAD_ITEM_BYTES } from './ReviewMaterialPreload';

describe('review material preload', () => {
  it("puts the records a closing check requires into the reviewer's first message and counts them as read", () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    const world = writeDraft(service, 'world_state', baselineWorld('base'));
    const claim = writeDraft(service, 'claim', hypothesisClaim('base'));
    const experiment = writeDraft(
      service,
      'experiment',
      recordedExperiment({
        hypothesisClaimId: 'claim-hyp',
        baselineWorldStateId: 'base',
        variantWorldStateId: 'base',
        restoredWorldStateId: 'base',
        verifyEvidenceIds: [],
        status: 'running',
        executed: false,
        baselineRestored: false,
      }),
    );
    const receipts = Object.values(
      (service.readRecord(sessionId, experiment.manifest.artifactId).record as { executionEvidence: object })
        .executionEvidence,
    ) as Array<{ uri: string; expectedHash: string }>;
    const granted = [world.contentUri, claim.contentUri, experiment.contentUri, ...receipts.map((ref) => ref.uri)];
    const release = grantDelegatedArtifactAccess('review-child', sessionId, granted, [], resolver);
    try {
      const text = preloadReviewMaterial('review-child', sessionId, { service, resolver });
      expect(text.indexOf(experiment.contentUri)).toBeLessThan(text.indexOf(claim.contentUri));
      expect(text).not.toContain(world.contentUri);
      const reads = delegatedContentReads('review-child');
      for (const [record, kind, id] of [
        [claim, 'claim', 'claim-hyp'],
        [experiment, 'experiment', 'exp-1'],
      ] as const) {
        const current = service.currentRecordVersion(sessionId, kind, id);
        const read = reads.find((item) => item.uri === record.contentUri);
        expect(read && current && hashesEqual(read.hash, current.contentHash)).toBe(true);
      }
      for (const receipt of receipts)
        expect(reads.find((item) => item.uri === receipt.uri)?.hash).toBe(receipt.expectedHash.replace(/^sha256:/, ''));
      expect(reads.some((item) => item.uri === world.contentUri)).toBe(false);
    } finally {
      release();
    }
  });

  it('lists an item too large to include and leaves it unread until the reviewer reads it', () => {
    const { resolver, service, sessionId } = createInvestigationHarness();
    writeDraft(service, 'world_state', baselineWorld('base'));
    const claim = writeDraft(service, 'claim', {
      ...hypothesisClaim('base'),
      statement: 'x'.repeat(REVIEW_PRELOAD_ITEM_BYTES + 1),
    });
    const release = grantDelegatedArtifactAccess('review-large', sessionId, [claim.contentUri], [], resolver);
    try {
      const text = preloadReviewMaterial('review-large', sessionId, { service, resolver });
      expect(text).toContain(`read each before judging it:\n${claim.contentUri}`);
      expect(delegatedContentReads('review-large')).toEqual([]);
    } finally {
      release();
    }
  });
});
