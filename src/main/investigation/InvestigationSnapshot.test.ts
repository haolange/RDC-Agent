import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  observedClaim,
  overwriteInvestigationRecordBody,
  sampleCheckpoint,
  seedNote,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { debuggerCompletionGap } from './debuggerCompletion';
import { collectInvestigationClosingFacts } from './investigationClosingFacts';
import { findPartialInvestigationResults } from './partialInvestigationResults';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/** The URIs `load` fetched, in order, while `work` ran. */
async function loadedBy(resolver: SessionArtifactResolver, work: () => Promise<unknown>): Promise<string[]> {
  const load = vi.spyOn(resolver, 'load');
  try {
    await work();
    return load.mock.calls.map(([, uri]) => uri);
  } finally {
    load.mockRestore();
  }
}

describe('investigation snapshot', () => {
  it('answers a whole closing check from one read of each stored file', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    await writeDraft(service, 'world_state', baselineWorld('ws'));
    const claims = Array.from({ length: 12 }, (_, index) => `claim-${index}`);
    for (const [index, id] of claims.entries()) {
      await writeDraft(service, 'evidence', evidenceOf('ws', note, `ev-${index}`));
      await writeDraft(service, 'claim', observedClaim('ws', id, [`ev-${index}`]));
    }
    await writeDraft(service, 'checkpoint', sampleCheckpoint({ currentWorldStateId: 'ws' }));
    const cold = new (service.constructor as new (deps: object) => typeof service)({ resolver });
    const read = vi.spyOn(resolver, 'loadSync');
    const loaded = await loadedBy(resolver, async () => {
      const snapshot = await cold.snapshot(SESSION_ID);
      collectInvestigationClosingFacts(snapshot);
      findPartialInvestigationResults(snapshot, 'debugger', { investigationStartedAt: 0 });
      debuggerCompletionGap({ claimIds: claims, evidenceIds: [], experimentIds: [] } as never, snapshot, []);
    });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(new Set(loaded).size).toBe(loaded.length);
    // The index, a manifest and a body for each of the 26 records, and the one note all the evidence cites.
    expect(loaded).toHaveLength(1 + 26 * 2 + 1);
  });

  it('opens the same snapshot while nothing changed, and after a write reads only the files it changed', async () => {
    const { resolver, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-first'));
    const opened = await service.snapshot(SESSION_ID);
    expect(await service.snapshot(SESSION_ID)).toBe(opened);
    const second = await writeDraft(service, 'world_state', baselineWorld('ws-second'));
    const loaded = await loadedBy(resolver, () => service.snapshot(SESSION_ID));
    expect(loaded.sort()).toEqual([
      'session://investigation/index.json',
      `session://investigation/manifests/${second.manifest.artifactId}.json`,
      second.contentUri,
    ]);
    expect(opened.list()).toHaveLength(1);
  });

  it('checks again when a stored body or a cited file changes outside the store', async () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    const world = await writeDraft(service, 'world_state', baselineWorld('ws-cited'));
    const evidence = await writeDraft(service, 'evidence', evidenceOf('ws-cited', note, 'ev-cited'));
    const { artifactId } = evidence.manifest;
    expect((await service.snapshot(SESSION_ID)).record(artifactId).record).toMatchObject({ evidenceId: 'ev-cited' });

    resolver.write(SESSION_ID, note.uri, '{"note":"changed"}\n', { mimeType: 'application/json' });
    const changed = await service.snapshot(SESSION_ID);
    expect(() => changed.record(artifactId)).toThrow(/INVESTIGATION_HASH_MISMATCH/);
    seedNote(resolver);
    expect((await service.snapshot(SESSION_ID)).record(artifactId).record).toMatchObject({ evidenceId: 'ev-cited' });

    overwriteInvestigationRecordBody(resolver, world.manifest.artifactId, baselineWorld('ws-other'));
    const tampered = await service.snapshot(SESSION_ID);
    expect(() => tampered.list()).toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/);
  });

  it('runs concurrent writes one after another, each prepared on what the one before it committed', async () => {
    const { service } = createInvestigationHarness();
    const seen: number[] = [];
    const write = (id: string) =>
      service.writeRecord(SESSION_ID, (snapshot) => {
        seen.push(snapshot.index.artifacts.length);
        return { kind: 'world_state', mission: 'debugger', title: id, summary: id, record: baselineWorld(id) };
      });
    const opened = service.snapshot(SESSION_ID);
    await Promise.all([write('ws-a'), write('ws-b'), write('ws-c')]);
    expect(seen).toEqual([0, 1, 2]);
    expect((await opened).index.artifacts).toEqual([]);
    expect((await service.snapshot(SESSION_ID)).list().map((entry) => entry.recordKey)).toEqual([
      'ws-a',
      'ws-b',
      'ws-c',
    ]);
  });
});
