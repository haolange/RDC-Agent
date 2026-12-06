import { describe, expect, it } from 'vitest';
import { RdcExecutionReceipts } from '../../rdc/RdcExecutionReceipts';
import {
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  exclusiveWorld,
  hypothesisClaim,
  observedClaim,
  recordedExperiment,
  replaceInvestigationRecordBody,
  seedNote,
  SESSION_ID,
  writeDraft,
  writeReadyReport,
} from '../../testing/investigationTestFixtures';
import { missingDeliverables } from '../missionDeliverables';
import { readInvestigationForRenderer } from '../rendererRead';
import { selectPointer, toolResultDocument } from './evidencePointer';
import type { VisualBlock, VisualReportRecord } from '@shared/types/investigationVisualReport';

const PNG = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9X8AAAAASUVORK5CYII=',
];
const RESULT_URI = 'session://tool-outputs/rdc-call-1.json';

function toolResult(text: unknown, images: Array<{ uri: string; hash: string; bytes: number }>, truncated = false) {
  return JSON.stringify({
    owner: SESSION_ID,
    source: { toolName: 'rd_call', toolCallId: 'call-1' },
    hash: 'a'.repeat(64),
    size: 1,
    mime: 'application/json',
    content: [
      { type: 'text', text: JSON.stringify(text) },
      ...images.map((image) => ({ type: 'image', ref: image.uri, hash: image.hash, mimeType: 'image/png', bytes: 70 })),
    ],
    details: truncated ? { truncated: true } : null,
  });
}

function setup() {
  const { resolver, service } = createInvestigationHarness();
  const receipts = new RdcExecutionReceipts(resolver, () => 'test-receipt-key');
  const images = PNG.map((base64, index) => {
    const bytes = Buffer.from(base64, 'base64');
    const uri = `session://tool-outputs/image-${index}.png`;
    return { uri, hash: resolver.write(SESSION_ID, uri, bytes, { mimeType: 'image/png' }).hash, bytes: bytes.length };
  });
  const payload = {
    result: {
      frame: { gpu_ms: 4.25 },
      events: [
        { eventId: 11, name: 'Shadow pass', duration: 120 },
        { eventId: 12, name: 'Main pass', duration: 80, 'a/b': 1 },
      ],
      usage: {
        truncated: true,
        items: [
          { resource: 'ShadowMap', eventId: 12, read: true, write: false },
          { resource: 'ShadowMap', eventId: 11, read: false, write: true },
        ],
      },
      shader: { before: 'float k = 1.0;\nreturn k;', after: 'float k = 0.5;\nreturn k;' },
    },
  };
  const written = resolver.write(SESSION_ID, RESULT_URI, toolResult(payload, images), {
    mimeType: 'application/json',
  });
  for (const id of ['ws-baseline', 'ws-variant', 'ws-restored'])
    writeDraft(service, 'world_state', id === 'ws-baseline' ? baselineWorld(id) : exclusiveWorld(id));
  const evidence = writeDraft(
    service,
    'evidence',
    evidenceOf('ws-baseline', { uri: RESULT_URI, hash: `sha256:${written.hash}` }),
  );
  writeDraft(service, 'claim', hypothesisClaim('ws-baseline'));
  writeDraft(
    service,
    'experiment',
    recordedExperiment({
      hypothesisClaimId: 'claim-hyp',
      baselineWorldStateId: 'ws-baseline',
      variantWorldStateId: 'ws-variant',
      restoredWorldStateId: 'ws-restored',
      verifyEvidenceIds: ['ev-1'],
    }),
  );
  const claim = writeDraft(service, 'claim', observedClaim('ws-baseline'));
  const report = writeReadyReport(service, {
    mission: 'debugger',
    source: claim,
    claimIds: ['claim-obs'],
    experimentIds: ['exp-1'],
  });
  const reportRef = { artifactId: report.manifest.artifactId, expectedHash: report.contentHash };
  const record = (lead: VisualBlock[], blocks: VisualBlock[] = []): VisualReportRecord => ({
    title: 'Shadow pass cost',
    mission: 'debugger',
    report: reportRef,
    lead,
    sections: blocks.length ? [{ heading: 'Detail', blocks }] : [],
  });
  const write = (body: VisualReportRecord, status: 'draft' | 'ready' = 'ready') =>
    service.writeRecord(SESSION_ID, {
      kind: 'visual_report',
      mission: 'debugger',
      title: body.title,
      summary: 'Visual report',
      record: body,
      sourceRefs: [reportRef],
      status,
    });
  const read = (artifactId: string, expectedHash?: string) =>
    readInvestigationForRenderer(SESSION_ID, artifactId, expectedHash ?? '', { service, resolver, receipts });
  return { resolver, service, images, evidence, report, reportRef, record, write, read };
}

const variantMedian = { from: 'measurement', experimentId: 'exp-1', phase: 'variant', stat: 'median' } as const;
const gpuTime = {
  from: 'evidence',
  evidenceId: 'ev-1',
  artifact: RESULT_URI,
  pointer: '/result/frame/gpu_ms',
} as const;
const eventRows = {
  evidenceId: 'ev-1',
  artifact: RESULT_URI,
  pointer: '/result/events',
  columns: [
    { key: 'name', label: 'Pass' },
    { key: 'duration', label: 'GPU', format: 'microseconds' as const },
  ],
};

describe('visual report bindings', () => {
  it('counts as the visual report deliverable for the report version it lays out', () => {
    const { report, record, write, service } = setup();
    expect(missingDeliverables(['visual_report'], service, SESSION_ID, report)).toHaveLength(1);
    write(record([{ type: 'metric', label: 'GPU frame', value: gpuTime, format: 'milliseconds' }]));
    expect(missingDeliverables(['visual_report'], service, SESSION_ID, report)).toEqual([]);
  });

  it('fails only its own read when its body no longer matches the record schema', () => {
    const { resolver, report, reportRef, record, write, service } = setup();
    const { artifactId } = write(
      record([{ type: 'metric', label: 'GPU frame', value: gpuTime, format: 'milliseconds' }]),
    ).manifest;
    replaceInvestigationRecordBody(resolver, artifactId, { title: 'Earlier layout', report: reportRef, layout: [] });
    expect(service.list(SESSION_ID).map((entry) => entry.artifactId)).toContain(artifactId);
    expect(service.readGraphRecords(SESSION_ID).map((read) => read.manifest.artifactId)).toContain(
      report.manifest.artifactId,
    );
    expect(() => service.readRecord(SESSION_ID, artifactId)).toThrow(
      new RegExp(`INVESTIGATION_SCHEMA_INVALID: ${artifactId} \\(visual_report\\)`),
    );
    expect(missingDeliverables(['visual_report'], service, SESSION_ID, report)).toHaveLength(1);
  });

  it('resolves every binding from the records at write time and echoes what each pointed at', () => {
    const { images, record, write } = setup();
    const result = write(
      record(
        [
          { type: 'metric', label: 'Shadow draw', value: variantMedian, format: 'milliseconds' },
          { type: 'metric', label: 'GPU frame', value: gpuTime, format: 'milliseconds' },
        ],
        [
          {
            type: 'imageCompare',
            title: 'Shadow map',
            before: { uri: images[0]!.uri, expectedHash: images[0]!.hash },
            after: { uri: images[1]!.uri, expectedHash: `sha256:${images[1]!.hash}` },
          },
          {
            type: 'chart',
            kind: 'bar',
            title: 'Pass cost',
            source: { from: 'rows', rows: eventRows, category: 'name' },
          },
          { type: 'table', title: 'Passes', source: eventRows },
        ],
      ),
    );
    expect(result.manifest.status).toBe('ready');
    expect(result.echo).toEqual([
      expect.objectContaining({ path: 'lead/0', value: '0.002 milliseconds', source: 'exp-1 variant median' }),
      expect.objectContaining({ path: 'lead/1', value: '4.25 milliseconds' }),
      expect.objectContaining({ path: 'sections/0/blocks/0', value: 'before → after' }),
      expect.objectContaining({ path: 'sections/0/blocks/1', value: '2 categories × 1 series in microseconds' }),
      expect.objectContaining({ path: 'sections/0/blocks/2', value: '2 rows' }),
    ]);
  });

  it('rejects a draft, a stale report version, and lists every failing binding by its path at once', () => {
    const { images, record, write } = setup();
    const lead: VisualBlock[] = [{ type: 'metric', label: 'GPU frame', value: gpuTime }];
    expect(() => write(record(lead), 'draft')).toThrow(/no draft stage/);
    expect(() =>
      write(
        record(
          [{ type: 'metric', label: 'Missing', value: { ...gpuTime, pointer: '/result/frame/cpu_ms' } }],
          [
            { type: 'metric', label: 'Elsewhere', value: { ...gpuTime, evidenceId: 'ev-elsewhere' } },
            { type: 'image', caption: 'Shot', image: { uri: images[0]!.uri, expectedHash: 'f'.repeat(64) } },
            { type: 'metric', label: 'Seconds as bytes', value: variantMedian, format: 'bytes' },
          ],
        ),
      ),
    ).toThrow(
      expect.objectContaining({
        code: 'INVESTIGATION_REF_UNRESOLVED',
        message: expect.stringMatching(
          /lead\/0: \/result\/frame\/cpu_ms does not exist[\s\S]*sections\/0\/blocks\/0: evidence ev-elsewhere is not part of the report[\s\S]*sections\/0\/blocks\/1: [\s\S]*is cited with sha256:[\s\S]*sections\/0\/blocks\/2: a value in microseconds cannot read as bytes/,
        ),
      }),
    );
  });

  it('draws the blocks that still resolve when cited evidence is revised, and marks a superseded report', () => {
    const { resolver, service, evidence, record, write, read, report, reportRef } = setup();
    const visual = write(
      record(
        [{ type: 'metric', label: 'Shadow draw', value: variantMedian }],
        [{ type: 'metric', label: 'GPU frame', value: gpuTime }],
      ),
    );
    const fromReport = read(report.manifest.artifactId, report.contentHash);
    expect(fromReport.ok && fromReport.visualReport).toMatchObject({
      artifactId: visual.manifest.artifactId,
      reportCurrent: true,
      lead: [{ path: 'lead/0', view: { type: 'metric', value: { value: 2, format: 'microseconds' } } }],
    });

    // The revised evidence no longer cites the result the GPU metric points into; the report itself still reads.
    writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      supersedes: evidence.manifest.artifactId,
    });
    const own = read(visual.manifest.artifactId);
    expect(own.ok && own.visualReport).toMatchObject({
      reportCurrent: true,
      lead: [{ view: { type: 'metric' } }],
      sections: [{ blocks: [{ path: 'sections/0/blocks/0', view: { type: 'unreadable' } }] }],
    });

    service.writeRecord(SESSION_ID, {
      kind: 'report',
      mission: 'debugger',
      title: 'Revised',
      summary: 'Revised report',
      record: report.record,
      sourceRefs: report.manifest.sourceRefs,
      supersedes: reportRef.artifactId,
      status: 'ready',
    });
    const superseded = read(visual.manifest.artifactId);
    expect(superseded.ok && superseded.visualReport?.reportCurrent).toBe(false);
  });

  it('resolves RDC blocks from the cited records: graph basis, lifetime accesses, timing order, capture alignment', () => {
    const { record, write, read, service } = setup();
    const pointer = (path: string) => ({ evidenceId: 'ev-1', artifact: RESULT_URI, pointer: path });
    writeDraft(service, 'world_state', { ...baselineWorld('ws-other'), captureRef: 'captures/other.rdc' });
    const captures = [
      { label: 'Sample', worldStateId: 'ws-baseline' },
      { label: 'Other', worldStateId: 'ws-other' },
    ];
    const visual = write(
      record(
        [{ type: 'metric', label: 'GPU frame', value: gpuTime }],
        [
          { type: 'claim', claimId: 'claim-obs' },
          {
            type: 'passGraph',
            title: 'Frame graph',
            nodes: [
              { id: 'shadow', label: 'Shadow', cites: { claimId: 'claim-obs' } },
              { id: 'main', label: 'Main', cites: { evidenceId: 'ev-1' } },
            ],
            edges: [{ from: 'shadow', to: 'main', cites: { evidenceId: 'ev-1' } }],
          },
          {
            type: 'resourceLifetime',
            title: 'Shadow map',
            source: {
              ...pointer('/result/usage/items'),
              columns: ['resource', 'eventId', 'read', 'write'].map((key) => ({ key, label: key })),
            },
            event: 'eventId',
            lane: 'resource',
            read: 'read',
            write: 'write',
          },
          {
            type: 'gpuTiming',
            title: 'Pass time',
            source: { from: 'rows', rows: eventRows, category: 'name', duration: 'duration' },
          },
          {
            type: 'shaderDiff',
            title: 'Shadow PS',
            before: pointer('/result/shader/before'),
            after: pointer('/result/shader/after'),
          },
          {
            type: 'captureAlignment',
            title: 'Across captures',
            captures,
            rows: [{ axis: 'Present color', cells: [{ claimId: 'claim-obs' }, null] }],
          },
        ],
      ),
    );
    const own = read(visual.manifest.artifactId);
    expect(own.ok && own.visualReport?.sections[0]?.blocks.map((slot) => slot.view)).toEqual([
      expect.objectContaining({ type: 'claim', claim: expect.objectContaining({ claimId: 'claim-obs' }) }),
      expect.objectContaining({
        nodes: [expect.objectContaining({ basis: 'observed' }), expect.objectContaining({ basis: 'observed' })],
        edges: [{ from: 'shadow', to: 'main', basis: 'observed' }],
      }),
      {
        type: 'resourceLifetime',
        title: 'Shadow map',
        lanes: [
          {
            label: 'ShadowMap',
            marks: [
              { eventId: 11, access: 'write' },
              { eventId: 12, access: 'read' },
            ],
          },
        ],
        incomplete: true,
      },
      expect.objectContaining({ chart: expect.objectContaining({ categories: ['Shadow pass', 'Main pass'] }) }),
      expect.objectContaining({ before: 'float k = 1.0;\nreturn k;', after: 'float k = 0.5;\nreturn k;' }),
      expect.objectContaining({
        captures: ['Sample', 'Other'],
        rows: [
          {
            axis: 'Present color',
            cells: [{ statement: 'The present color is magenta.', verification: 'observed' }, null],
          },
        ],
      }),
    ]);

    const lead: VisualBlock[] = [{ type: 'metric', label: 'GPU frame', value: gpuTime }];
    expect(() =>
      write(
        record(lead, [
          {
            type: 'passGraph',
            title: 'Graph',
            nodes: [
              { id: 'a', label: 'A', cites: { claimId: 'claim-obs' } },
              { id: 'c', label: 'C', cites: { claimId: 'claim-obs' } },
            ],
            edges: [{ from: 'a', to: 'b', cites: { evidenceId: 'ev-1' } }],
          },
          {
            type: 'shaderDiff',
            title: 'Same',
            before: pointer('/result/shader/before'),
            after: pointer('/result/shader/before'),
          },
          {
            type: 'captureAlignment',
            title: 'Other capture',
            captures,
            rows: [{ axis: 'Present color', cells: [null, { claimId: 'claim-obs' }] }],
          },
        ]),
      ),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(
          /sections\/0\/blocks\/0: edge 0 joins "a" → "b"[\s\S]*sections\/0\/blocks\/1: before and after are the same text[\s\S]*sections\/0\/blocks\/2: rows\/0\/cells\/1: claim claim-obs is about captures\/sample.rdc, not Other/,
        ),
      }),
    );
  });

  it('points only through own properties with RFC 6901 escapes and refuses a result truncated when recorded', () => {
    const { resolver } = setup();
    expect(selectPointer({ 'a/b': { '~x': [5, 6] } }, '/a~1b/~0x/1')).toBe(6);
    expect(() => selectPointer({ list: [1] }, '/list/length')).toThrow(/does not exist/);
    expect(() => selectPointer({}, '/constructor')).toThrow(/does not exist/);
    const truncated = resolver.write(
      SESSION_ID,
      'session://tool-outputs/cut.json',
      toolResult({ result: 1 }, [], true),
      {
        mimeType: 'application/json',
      },
    );
    expect(() =>
      toolResultDocument(resolver, SESSION_ID, {
        uri: 'session://tool-outputs/cut.json',
        expectedHash: truncated.hash,
      }),
    ).toThrow(/truncated when it was recorded/);
  });
});
