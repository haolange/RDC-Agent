import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SESSION_ARTIFACT_ROOT_DIR } from '../sessions/artifacts/sessionArtifactContract';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  overwriteInvestigationManifest,
  writeDraft,
} from '../testing/investigationTestFixtures';
import {
  mapRightRailInvestigationArtifacts,
  listInvestigationArtifacts,
  type InvestigationArtifactsSource,
  type InvestigationArtifactsView,
} from './rightRailInvestigationArtifacts';
import { mapRightRailOutputs } from './rightRailProjectionMappers';
import type { InvestigationIndexEntry } from '../investigation/investigationRecordKeys';
import type { InvestigationArtifactManifest } from '@shared/types/renderdocInvestigation';

const entry = (
  artifactId: string,
  createdAt: string,
  extras: Partial<InvestigationIndexEntry> = {},
): InvestigationIndexEntry => ({
  artifactId,
  kind: extras.kind ?? 'evidence',
  recordType: extras.recordType ?? 'EvidenceRecord',
  status: extras.status ?? 'ready',
  contentUri: `rdc://investigation/records/${artifactId}.json`,
  manifestUri: `rdc://investigation/manifests/${artifactId}.json`,
  contentHash: extras.contentHash ?? 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  createdAt,
  supersedes: extras.supersedes,
  recordKey: extras.recordKey ?? artifactId,
});

const manifestOf = (
  artifactId: string,
  extras: Partial<InvestigationArtifactManifest> = {},
): InvestigationArtifactManifest => ({
  artifactId,
  mission: extras.mission ?? 'debugger',
  kind: extras.kind ?? 'evidence',
  status: extras.status ?? 'ready',
  title: extras.title ?? artifactId,
  summary: extras.summary ?? '',
  contentRef: extras.contentRef ?? `rdc://investigation/records/${artifactId}.json`,
  sourceRefs: extras.sourceRefs ?? [{ artifactId: 'src-1', expectedHash: 'sha256:1' }],
  contentHash: extras.contentHash ?? 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  recordType: extras.recordType ?? 'EvidenceRecord',
  worldStateId: extras.worldStateId,
  supersedes: extras.supersedes,
  createdAt: extras.createdAt ?? '2026-01-01T00:00:00.000Z',
});

const sourceOf = (
  entries: InvestigationIndexEntry[],
  manifests: Array<[string, InvestigationArtifactManifest | null]> = [],
  view: Partial<InvestigationArtifactsView> = {},
): InvestigationArtifactsSource => ({
  snapshot: async () => ({
    projection: () => ({ artifacts: entries, storeDegraded: false }),
    manifests: () => new Map(manifests),
    record: () => {
      throw new Error('No record body was supplied to this projection fixture.');
    },
    ...view,
  }),
});

describe('mapRightRailInvestigationArtifacts', () => {
  it('keeps createdAt order and artifactId tie-break', async () => {
    const late = entry('b-late', '2026-01-02T00:00:00.000Z');
    const earlyB = entry('b-early', '2026-01-01T00:00:00.000Z');
    const earlyA = entry('a-early', '2026-01-01T00:00:00.000Z');
    const result = await mapRightRailInvestigationArtifacts(
      'session-a',
      sourceOf(
        [late, earlyB, earlyA],
        [earlyA, earlyB, late].map((item) => [item.artifactId, manifestOf(item.artifactId)]),
      ),
    );
    expect(result.rows.map((row) => row.artifactId)).toEqual(['b-late', 'b-early', 'a-early']);
    expect(result.rows.every((row) => !row.degraded)).toBe(true);
    expect(result.rows.every((row) => row.contentHash.startsWith('sha256:') && row.contentHash.length === 71)).toBe(
      true,
    );
    expect(result.rows.every((row) => row.contentHashShort === 'sha256:aaaaaaaaaaaa')).toBe(true);
  });

  it('counts superseded ids and keeps them out of rows', async () => {
    const old = entry('old', '2026-01-01T00:00:00.000Z', { status: 'superseded' });
    const next = entry('next', '2026-01-02T00:00:00.000Z', { supersedes: 'old' });
    const result = await mapRightRailInvestigationArtifacts(
      'session-a',
      sourceOf(
        [old, next],
        [
          [old.artifactId, manifestOf('old')],
          [next.artifactId, manifestOf('next')],
        ],
      ),
    );
    expect(result.rows.map((row) => row.artifactId)).toEqual(['next']);
    expect(result.totalCount).toBe(1);
  });

  it('projects newest five and pages beyond fifty without dropping or repeating ties', async () => {
    const entries = Array.from({ length: 57 }, (_, index) =>
      entry(`art-${String(index).padStart(3, '0')}`, '2026-01-01T00:00:00.000Z'),
    );
    const source = sourceOf(
      entries,
      entries.map((item) => [item.artifactId, manifestOf(item.artifactId)]),
    );
    const result = await mapRightRailInvestigationArtifacts('session-a', source);
    expect(result.totalCount).toBe(57);
    expect(result.rows.map((row) => row.artifactId)).toEqual(['art-056', 'art-055', 'art-054', 'art-053', 'art-052']);
    const first = await listInvestigationArtifacts('session-a', undefined, source);
    expect(first.rows).toHaveLength(50);
    expect(first.nextCursor).toEqual({ createdAt: entries[0].createdAt, artifactId: 'art-007' });
    const second = await listInvestigationArtifacts('session-a', first.nextCursor, source);
    expect(second.rows).toHaveLength(7);
    expect(second.nextCursor).toBeUndefined();
    expect(new Set([...first.rows, ...second.rows].map((row) => row.artifactId)).size).toBe(57);
    expect(second.rows.at(-1)?.artifactId).toBe('art-000');
  });

  it('changes the graph revision when a record outside the visible five changes', async () => {
    const older = entry('older', '2026-01-01T00:00:00.000Z');
    const newest = Array.from({ length: 5 }, (_, index) => entry(`new-${index}`, '2026-01-02T00:00:00.000Z'));
    const project = async (version: InvestigationIndexEntry) => {
      const entries = [version, ...newest];
      return await mapRightRailInvestigationArtifacts(
        'session-a',
        sourceOf(
          entries,
          entries.map(({ artifactId, contentHash, status }) => [
            artifactId,
            manifestOf(artifactId, { contentHash, status }),
          ]),
        ),
      );
    };
    const before = await project(older);
    const after = await project({ ...older, status: 'stale' });
    expect(after.rows).toEqual(before.rows);
    expect(after.totalCount).toBe(before.totalCount);
    expect(after.surfaceRevisions?.graph).not.toBe(before.surfaceRevisions?.graph);
  });

  it('tracks a visual report outside the visible five by the version it actually lays out', async () => {
    const createdAt = '2026-01-01T00:00:00.000Z';
    const report = entry('report', createdAt, { kind: 'report', recordType: 'InvestigationReport' });
    const other = entry('other', createdAt, { kind: 'report', recordType: 'InvestigationReport' });
    const visual = entry('visual', createdAt, { kind: 'visual_report', recordType: 'VisualReport' });
    const newest = Array.from({ length: 5 }, (_, index) => entry(`new-${index}`, '2026-01-02T00:00:00.000Z'));
    const bound = { artifactId: report.artifactId, expectedHash: report.contentHash };
    const sources = [bound, { artifactId: other.artifactId, expectedHash: other.contentHash }];
    const project = async (version: InvestigationIndexEntry) => {
      const entries = [report, other, version, ...newest];
      const manifests: Array<[string, InvestigationArtifactManifest]> = entries.map(
        ({ artifactId, kind, contentHash }) => [
          artifactId,
          manifestOf(artifactId, { kind, contentHash, sourceRefs: artifactId === version.artifactId ? sources : [] }),
        ],
      );
      const record: InvestigationArtifactsView['record'] = (artifactId, expectedHash) => {
        expect(artifactId).toBe(version.artifactId);
        expect(expectedHash).toBe(version.contentHash);
        return {
          record: {
            title: 'Visual report',
            mission: 'debugger',
            report: bound,
            surface: { root: 'heading', components: [{ id: 'heading', type: 'heading', text: 'Report' }] },
          },
        };
      };
      return await mapRightRailInvestigationArtifacts('session-a', sourceOf(entries, manifests, { record }));
    };
    const reportVersion = `${report.artifactId}#${report.contentHash.slice('sha256:'.length)}`;
    const before = await project(visual);
    const after = await project({ ...visual, contentHash: `sha256:${'b'.repeat(64)}` });
    expect(after.rows).toEqual(before.rows);
    expect(after.surfaceRevisions?.graph).toBe(before.surfaceRevisions?.graph);
    expect(Object.keys(after.surfaceRevisions?.visualByReportVersion ?? {})).toEqual([reportVersion]);
    expect(after.surfaceRevisions?.visualByReportVersion[reportVersion]).not.toBe(
      before.surfaceRevisions?.visualByReportVersion[reportVersion],
    );
  });

  it('marks a missing or mismatched manifest as degraded instead of dropping the row', async () => {
    const missing = entry('missing', '2026-01-01T00:00:00.000Z');
    const drifted = entry('drifted', '2026-01-02T00:00:00.000Z');
    const result = await mapRightRailInvestigationArtifacts(
      'session-a',
      sourceOf(
        [missing, drifted],
        [
          [
            drifted.artifactId,
            manifestOf('drifted', {
              contentHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            }),
          ],
        ],
      ),
    );
    expect(result.rows).toHaveLength(2);
    expect(result.rows[1]).toMatchObject({
      artifactId: 'missing',
      degraded: true,
      title: '',
      mission: 'unknown',
      contentHash: missing.contentHash,
    });
    expect(result.rows[0]).toMatchObject({
      artifactId: 'drifted',
      degraded: true,
      title: '',
      mission: 'debugger',
      contentHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    expect(result.rows[1]?.contentHashShort).toBe('sha256:aaaaaaaaaaaa');
  });

  it('keeps a valid row when a sibling manifest is drifted', async () => {
    const { resolver, service } = createInvestigationHarness();
    const good = await writeDraft(service, 'world_state', baselineWorld('ws-good'), { title: 'good world' });
    const bad = await writeDraft(service, 'world_state', baselineWorld('ws-bad'), { title: 'bad world' });
    overwriteInvestigationManifest(resolver, bad.manifest.artifactId, {
      contentHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT|INVESTIGATION_HASH_MISMATCH/,
    );
    const result = await mapRightRailInvestigationArtifacts(SESSION_ID, service);
    expect(result.rows).toHaveLength(2);
    expect(result.rows.find((row) => row.artifactId === good.manifest.artifactId)).toMatchObject({
      degraded: false,
      title: 'good world',
    });
    expect(result.rows.find((row) => row.artifactId === bad.manifest.artifactId)).toMatchObject({
      degraded: true,
      title: '',
    });
  });

  it('empties the card only when the investigation index itself is unavailable', async () => {
    const { sessionPath, service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-idx'));
    writeFileSync(
      path.join(sessionPath, SESSION_ARTIFACT_ROOT_DIR, 'investigation', 'index.json'),
      '{not-json',
      'utf8',
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).list()).rejects.toThrow(
      /INVESTIGATION_INDEX_CORRUPT/,
    );
    expect(await mapRightRailInvestigationArtifacts(SESSION_ID, service)).toEqual({
      rows: [],
      totalCount: 0,
      storeDegraded: true,
    });
  });

  it('returns an honest empty view model when the index itself is unavailable', async () => {
    const result = await mapRightRailInvestigationArtifacts(
      'session-a',
      sourceOf([], [], {
        projection: () => {
          throw new Error('INVESTIGATION_INDEX_CORRUPT');
        },
      }),
    );
    expect(result).toEqual({ rows: [], totalCount: 0, storeDegraded: true });
  });

  it('does not invent a debugger mission when the manifest is missing', async () => {
    const orphan = entry('orphan', '2026-01-01T00:00:00.000Z');
    const result = await mapRightRailInvestigationArtifacts('session-a', sourceOf([orphan], []));
    expect(result.rows[0]).toMatchObject({
      artifactId: 'orphan',
      mission: 'unknown',
      degraded: true,
      contentHash: orphan.contentHash,
    });
  });

  it('does not mix output_register files into investigation rows', async () => {
    const investigation = await mapRightRailInvestigationArtifacts(
      'session-a',
      sourceOf([entry('inv-1', '2026-01-01T00:00:00.000Z')], [['inv-1', manifestOf('inv-1')]]),
    );
    const outputs = mapRightRailOutputs({
      sessionId: 'session-a',
      branchId: 'branch-a',
      runs: [{ runId: 'run-1', startedAt: 1 } as never],
      sources: [
        {
          id: 'out-1',
          kind: 'output',
          runId: 'run-1',
          title: 'report.md',
          fileName: 'report.md',
          filePath: 'D:/out/report.md',
          source: 'report',
          mimeType: 'text/markdown',
          sizeBytes: 12,
          createdAt: 1,
          updatedAt: 1,
          exists: true,
        },
      ],
    });
    expect(investigation.rows.some((row) => row.artifactId === 'out-1' || 'path' in row)).toBe(false);
    expect(outputs.current.some((item) => item.id === 'inv-1')).toBe(false);
    expect(outputs.current.map((item) => item.id)).toEqual(['out-1']);
  });
});

it('does not report a failed filesystem read as an empty successful page', async () => {
  const source: InvestigationArtifactsSource = {
    snapshot: async () => {
      throw new Error('EACCES');
    },
  };
  expect(await listInvestigationArtifacts('session-a', undefined, source)).toEqual({
    rows: [],
    totalCount: 0,
    storeDegraded: true,
  });
});
