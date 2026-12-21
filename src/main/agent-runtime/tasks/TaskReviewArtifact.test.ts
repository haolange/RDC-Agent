import { rmSync } from 'node:fs';
import { expect, it } from 'vitest';
import { baselineWorld, createInvestigationHarness, writeDraft } from '../../testing/investigationTestFixtures';
import { currentTaskReviewArtifactHash } from './TaskReviewArtifact';

it('resolves the current content hash and none for a superseded investigation record, without altering it', async () => {
  const { sessionId, sessionPath, service, resolver } = createInvestigationHarness();
  try {
    const first = await writeDraft(service, 'world_state', baselineWorld('review-world'));
    const hash = first.contentHash.replace(/^sha256:/, '');
    const current = async (uri: string) => await currentTaskReviewArtifactHash(sessionId, uri, resolver, service);
    expect(await current(first.contentUri)).toBe(hash);
    expect(await current('session://tool-outputs/missing.json')).toBeNull();
    await writeDraft(service, 'world_state', baselineWorld('unrelated-world'));
    expect(await current(first.contentUri)).toBe(hash);
    const replacement = await writeDraft(service, 'world_state', baselineWorld('review-world'), {
      supersedes: first.manifest.artifactId,
    });
    expect(await current(first.contentUri)).toBeNull();
    expect(await current(replacement.contentUri)).toBe(replacement.contentHash.replace(/^sha256:/, ''));
    expect((await service.snapshot(sessionId)).record(first.manifest.artifactId).manifest.status).toBe('superseded');
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});
