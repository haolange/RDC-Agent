import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  overwriteInvestigationRecordBody,
  seedNote,
  writeDraft,
} from '../testing/investigationTestFixtures';

const isIntegrityRead = (uri: string) =>
  uri === 'session://investigation/index.json' || uri.startsWith('session://investigation/manifests/');

describe('verified investigation index across calls', () => {
  it('checks the index once while none of its files change, and again after the store writes', () => {
    const { resolver, service } = createInvestigationHarness();
    writeDraft(service, 'world_state', baselineWorld('ws-snapshot-first'));
    writeDraft(service, 'world_state', baselineWorld('ws-snapshot-second'));
    const read = vi.spyOn(resolver, 'read');
    try {
      service.list(SESSION_ID);
      expect(read.mock.calls.filter(([, uri]) => isIntegrityRead(uri)).length).toBeGreaterThan(0);
      read.mockClear();
      service.list(SESSION_ID);
      service.findRecordRef(SESSION_ID, 'ws-snapshot-first');
      expect(read.mock.calls.filter(([, uri]) => isIntegrityRead(uri))).toEqual([]);

      writeDraft(service, 'world_state', baselineWorld('ws-snapshot-third'));
      read.mockClear();
      expect(service.list(SESSION_ID)).toHaveLength(3);
      expect(read.mock.calls.filter(([, uri]) => isIntegrityRead(uri)).length).toBeGreaterThan(0);
    } finally {
      read.mockRestore();
    }
  });

  it('runs the full check again when a stored body changes outside the store', () => {
    const { resolver, service } = createInvestigationHarness();
    const written = writeDraft(service, 'world_state', baselineWorld('ws-snapshot-tampered'));
    service.list(SESSION_ID);
    overwriteInvestigationRecordBody(resolver, written.manifest.artifactId, baselineWorld('ws-snapshot-other'));
    expect(() => service.list(SESSION_ID)).toThrow(/INVESTIGATION_HASH_MISMATCH|INVESTIGATION_INDEX_CORRUPT/);
  });

  it('reads record bodies and cited files once while they are unchanged, and checks a changed cited file again', () => {
    const { resolver, service } = createInvestigationHarness();
    const note = seedNote(resolver);
    writeDraft(service, 'world_state', baselineWorld('ws-cited'));
    const evidence = writeDraft(service, 'evidence', evidenceOf('ws-cited', note, 'ev-cited'));
    const read = vi.spyOn(resolver, 'read');
    try {
      service.readRecord(SESSION_ID, evidence.manifest.artifactId);
      service.list(SESSION_ID);
      read.mockClear();
      expect(service.readRecord(SESSION_ID, evidence.manifest.artifactId).record).toMatchObject({
        evidenceId: 'ev-cited',
      });
      service.list(SESSION_ID);
      const uris = read.mock.calls.map(([, uri]) => uri);
      expect(uris.filter((uri) => uri.startsWith('session://investigation/records/'))).toEqual([
        evidence.manifest.contentRef,
      ]);
      expect(uris).not.toContain(note.uri);
    } finally {
      read.mockRestore();
    }
    resolver.write(SESSION_ID, note.uri, '{"note":"changed"}\n', { mimeType: 'application/json' });
    expect(() => service.readRecord(SESSION_ID, evidence.manifest.artifactId)).toThrow(/INVESTIGATION_HASH_MISMATCH/);
  });
});
