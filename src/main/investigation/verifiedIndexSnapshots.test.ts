import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  overwriteInvestigationRecordBody,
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
});
