import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { subagentScopeId } from '@shared/utils/executionScope';
import { parseSurfaceLink } from '@shared/types/surface';
import { grantDelegatedArtifactAccess } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { GpuExecutionReceipts } from '../../gpu-tool/GpuExecutionReceipts';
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
import { ChatSurfaceRejected, readChatSurface, writeChatSurface } from './chatSurface';
import { selectPointer, toolResultDocument } from './evidencePointer';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { SurfaceComponent } from '@shared/types/surfaceSpec';

const PNG = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9X8AAAAASUVORK5CYII=',
];
const RESULT_URI = 'session://tool-outputs/gpu-call-1.json';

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

async function setup() {
  const { resolver, service } = createInvestigationHarness();
  const receipts = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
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
      pixels: { centre: [0.5, 0.25, 0, 1], centreAfter: [0.5, 0.25, 0, 1], edge: [255, 0, 0], edgeAfter: [0, 0, 0] },
    },
  };
  const written = resolver.write(SESSION_ID, RESULT_URI, toolResult(payload, images), {
    mimeType: 'application/json',
  });
  for (const id of ['ws-baseline', 'ws-variant', 'ws-restored'])
    await writeDraft(service, 'world_state', id === 'ws-baseline' ? baselineWorld(id) : exclusiveWorld(id));
  const evidence = await writeDraft(
    service,
    'evidence',
    evidenceOf('ws-baseline', { uri: RESULT_URI, hash: `sha256:${written.hash}` }),
  );
  await writeDraft(service, 'claim', hypothesisClaim('ws-baseline'));
  await writeDraft(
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
  const claim = await writeDraft(service, 'claim', observedClaim('ws-baseline'));
  const report = await writeReadyReport(service, {
    mission: 'debugger',
    source: claim,
    claimIds: ['claim-obs'],
    experimentIds: ['exp-1'],
  });
  const reportRef = { artifactId: report.manifest.artifactId, expectedHash: report.contentHash };
  /** The components one under another on a page; `extra` adds highlights or replaces the surface. */
  const record = (components: SurfaceComponent[], extra: Partial<VisualReportRecord> = {}): VisualReportRecord => ({
    title: 'Shadow pass cost',
    mission: 'debugger',
    report: reportRef,
    surface: {
      root: 'page',
      components: [{ id: 'page', type: 'stack', children: components.map((component) => component.id) }, ...components],
    },
    ...extra,
  });
  const write = async (body: VisualReportRecord, status: 'draft' | 'ready' = 'ready') =>
    await service.writeRecord(SESSION_ID, () => ({
      kind: 'visual_report',
      mission: 'debugger',
      title: body.title,
      summary: 'Visual report',
      record: body,
      sourceRefs: [reportRef],
      status,
    }));
  const read = async (artifactId: string, expectedHash?: string) =>
    await readInvestigationForRenderer(SESSION_ID, artifactId, expectedHash ?? '', { service, resolver, receipts });
  const deps = { service, resolver, receipts };
  return { resolver, service, images, evidence, report, reportRef, record, write, read, deps, written };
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

const pixel = (name: string) => ({ evidenceId: 'ev-1', artifact: RESULT_URI, pointer: `/result/pixels/${name}` });
const gpuStat: SurfaceComponent = {
  id: 'gpu',
  type: 'stat',
  label: 'GPU frame',
  value: gpuTime,
  format: 'milliseconds',
};

describe('visual report surfaces', () => {
  it('counts as the visual report deliverable for the report version it lays out', async () => {
    const { report, record, write, service } = await setup();
    expect(missingDeliverables(['visual_report'], await service.snapshot(SESSION_ID), report)).toHaveLength(1);
    await write(record([gpuStat]));
    expect(missingDeliverables(['visual_report'], await service.snapshot(SESSION_ID), report)).toEqual([]);
  });

  it('fails only its own read when its body is in an earlier format', async () => {
    const { resolver, report, reportRef, record, write, service } = await setup();
    const { artifactId } = (await write(record([gpuStat]))).manifest;
    replaceInvestigationRecordBody(resolver, artifactId, {
      title: 'Earlier layout',
      mission: 'debugger',
      report: reportRef,
      lead: [],
      sections: [],
    });
    expect((await service.snapshot(SESSION_ID)).list().map((entry) => entry.artifactId)).toContain(artifactId);
    expect((await service.snapshot(SESSION_ID)).graphRecords().map((read) => read.manifest.artifactId)).toContain(
      report.manifest.artifactId,
    );
    await expect(async () => (await service.snapshot(SESSION_ID)).record(artifactId)).rejects.toThrow(
      new RegExp(`INVESTIGATION_SCHEMA_INVALID: ${artifactId} \\(visual_report\\)`),
    );
    expect(missingDeliverables(['visual_report'], await service.snapshot(SESSION_ID), report)).toHaveLength(1);
  });

  const stack = (id: string, children: string[]): SurfaceComponent => ({ id, type: 'stack', children });
  const note = (id: string): SurfaceComponent => ({ id, type: 'heading', text: id });
  it.each<[string, (base: SurfaceComponent[]) => Partial<VisualReportRecord>, RegExp]>([
    [
      'a duplicate id',
      (base) => ({ surface: { root: 'page', components: [...base, note('gpu')] } }),
      /gpu: the id is used twice/,
    ],
    [
      'a missing child',
      () => ({ surface: { root: 'page', components: [stack('page', ['gone'])] } }),
      /child gone is not one/,
    ],
    [
      'a component laid out twice',
      () => ({
        surface: {
          root: 'page',
          components: [stack('page', ['a', 'b']), stack('a', ['c']), stack('b', ['c']), note('c')],
        },
      }),
      /c: laid out by a, b/,
    ],
    [
      'a cycle away from the root',
      () => ({ surface: { root: 'page', components: [stack('page', []), stack('a', ['b']), stack('b', ['a'])] } }),
      /a: not reachable from the root page[\s\S]*b: not reachable/,
    ],
    [
      'a branch deeper than a canvas nests',
      () => ({
        surface: {
          root: 'd1',
          components: [1, 2, 3, 4, 5, 6].map((level) => stack(`d${level}`, [`d${level + 1}`])).concat(note('d7')),
        },
      }),
      /d7: nested 7 deep; this surface nests at most 6/,
    ],
    [
      'a placeholder without a value and a value without a placeholder',
      () => ({
        surface: {
          root: 'page',
          components: [
            stack('page', ['words']),
            { id: 'words', type: 'text', markdown: 'Saved {saved}.', values: { spent: { value: gpuTime } } },
          ],
        },
      }),
      /\{saved\} has no entry in values[\s\S]*values\.spent is not used in markdown/,
    ],
    [
      'a highlight that is not a headline',
      (base) => ({ highlights: ['page'], surface: { root: 'page', components: base } }),
      /page is not a stat, imageCompare or chart/,
    ],
    [
      'a component type outside the catalog',
      () => ({
        surface: {
          root: 'page',
          components: [stack('page', ['x']), { id: 'x', type: 'video' } as unknown as SurfaceComponent],
        },
      }),
      /stack, row, grid/,
    ],
  ])('rejects %s before resolving anything', async (_name, change, message) => {
    const { record, write } = await setup();
    const base = record([gpuStat]).surface.components;
    await expect(async () => await write({ ...record([gpuStat]), ...change(base) })).rejects.toThrow(
      expect.objectContaining({ code: 'INVESTIGATION_SCHEMA_INVALID', message: expect.stringMatching(message) }),
    );
  });

  it('resolves every binding from the records at write time and echoes what each component pointed at', async () => {
    const { images, record, write } = await setup();
    const result = await write(
      record(
        [
          { id: 'shadow', type: 'stat', label: 'Shadow draw', value: variantMedian, format: 'milliseconds' },
          gpuStat,
          {
            id: 'summary',
            type: 'text',
            markdown: 'The frame spends {gpu}.',
            values: { gpu: { value: gpuTime, format: 'milliseconds' } },
          },
          {
            id: 'map',
            type: 'imageCompare',
            title: 'Shadow map',
            before: { uri: images[0]!.uri, expectedHash: images[0]!.hash },
            after: { uri: images[1]!.uri, expectedHash: `sha256:${images[1]!.hash}` },
          },
          {
            id: 'cost',
            type: 'chart',
            kind: 'bar',
            title: 'Pass cost',
            source: { from: 'rows', rows: eventRows, category: 'name' },
          },
          { id: 'passes', type: 'table', title: 'Passes', source: eventRows },
          {
            id: 'states',
            type: 'valueTable',
            title: 'Before and after',
            columns: ['Baseline', 'Variant'],
            format: 'milliseconds',
            baseline: 0,
            rows: [
              { label: 'GPU frame', cells: [gpuTime, gpuTime] },
              { label: 'Shadow draw', cells: [gpuTime, variantMedian] },
            ],
          },
          {
            id: 'samples',
            type: 'pixelSamples',
            title: 'Present colour',
            columns: ['Baseline', 'Variant'],
            rows: [
              { label: 'Centre', cells: [pixel('centre'), pixel('centreAfter')] },
              { label: 'Edge', cells: [pixel('edge'), pixel('edgeAfter')] },
            ],
          },
          {
            id: 'chain',
            type: 'evidenceChain',
            title: 'Why',
            items: [{ evidenceId: 'ev-1' }, { claimId: 'claim-obs' }],
          },
        ],
        { highlights: ['gpu', 'map'] },
      ),
    );
    expect(result.manifest.status).toBe('ready');
    expect(result.echo).toEqual([
      expect.objectContaining({
        path: 'components/shadow',
        value: '0.002 milliseconds',
        source: 'exp-1 variant median',
      }),
      expect.objectContaining({ path: 'components/gpu', value: '4.25 milliseconds' }),
      expect.objectContaining({ path: 'components/summary/values/gpu', value: '4.25 milliseconds' }),
      expect.objectContaining({ path: 'components/map', value: 'before → after' }),
      expect.objectContaining({ path: 'components/cost', value: '2 categories × 1 series in microseconds' }),
      expect.objectContaining({ path: 'components/passes', value: '2 rows' }),
      expect.objectContaining({ path: 'components/states', value: '2 × 2 in milliseconds, 1 unchanged' }),
      expect.objectContaining({ path: 'components/samples', value: '2 points × 2 states, 1 unchanged' }),
      expect.objectContaining({ path: 'components/chain', source: 'ev-1 → claim-obs' }),
    ]);
  });

  it('rejects a draft, a stale report version, and lists every failing binding by its component at once', async () => {
    const { images, record, write } = await setup();
    await expect(async () => await write(record([gpuStat]), 'draft')).rejects.toThrow(/no draft stage/);
    await expect(
      async () =>
        await write(
          record([
            { id: 'missing', type: 'stat', label: 'Missing', value: { ...gpuTime, pointer: '/result/frame/cpu_ms' } },
            { id: 'elsewhere', type: 'stat', label: 'Elsewhere', value: { ...gpuTime, evidenceId: 'ev-elsewhere' } },
            {
              id: 'shot',
              type: 'image',
              caption: 'Shot',
              image: { uri: images[0]!.uri, expectedHash: 'f'.repeat(64) },
            },
            { id: 'bytes', type: 'stat', label: 'Seconds as bytes', value: variantMedian, format: 'bytes' },
            {
              id: 'chain',
              type: 'evidenceChain',
              title: 'Why',
              items: [{ claimId: 'claim-obs' }, { claimId: 'claim-elsewhere' }],
            },
            {
              id: 'colour',
              type: 'pixelSamples',
              title: 'Colour',
              columns: ['Now'],
              rows: [{ label: 'GPU', cells: [{ ...pixel(''), pointer: '/result/frame' }] }],
            },
            { id: 'usage', type: 'actions', items: [{ label: 'Usage', action: { type: 'openUsageReport' } }] },
          ]),
        ),
    ).rejects.toThrow(
      expect.objectContaining({
        code: 'INVESTIGATION_REF_UNRESOLVED',
        message: expect.stringMatching(
          /components\/missing: \/result\/frame\/cpu_ms does not exist[\s\S]*components\/elsewhere: evidence ev-elsewhere is not part of the report[\s\S]*components\/shot: [\s\S]*is cited with sha256:[\s\S]*components\/bytes: a value in microseconds cannot read as bytes[\s\S]*components\/chain: claim claim-elsewhere[\s\S]*components\/colour: \/result\/frame is not an \[r, g, b\][\s\S]*components\/usage: only a chat interface opens the usage report/,
        ),
      }),
    );
  });

  it('draws the components that still resolve when cited evidence is revised, and marks a superseded report', async () => {
    const { resolver, service, evidence, record, write, read, report, reportRef } = await setup();
    const visual = await write(
      record(
        [
          { id: 'shadow', type: 'stat', label: 'Shadow draw', value: variantMedian },
          gpuStat,
          {
            id: 'chain',
            type: 'evidenceChain',
            title: 'Why',
            items: [{ claimId: 'claim-obs' }, { evidenceId: 'ev-1' }],
          },
        ],
        { highlights: ['shadow'] },
      ),
    );
    const fromReport = await read(report.manifest.artifactId, report.contentHash);
    expect(fromReport.ok && fromReport.visualReport).toMatchObject({
      artifactId: visual.manifest.artifactId,
      reportCurrent: true,
      highlights: ['shadow'],
      surface: {
        kind: 'canvas',
        root: 'page',
        nodes: {
          page: { type: 'stack', children: ['shadow', 'gpu', 'chain'] },
          shadow: { type: 'stat', value: { value: 2, format: 'microseconds' } },
          chain: {
            type: 'evidenceChain',
            items: [
              { kind: 'claim', claimId: 'claim-obs', verification: 'observed' },
              { kind: 'evidence', evidenceId: 'ev-1' },
            ],
          },
        },
      },
    });

    // The revised evidence no longer cites the result the GPU stat points into; the report itself still reads.
    await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      supersedes: evidence.manifest.artifactId,
    });
    const own = await read(visual.manifest.artifactId);
    expect(own.ok && own.visualReport?.surface.nodes).toMatchObject({
      shadow: { type: 'stat' },
      gpu: { type: 'unreadable' },
    });

    await service.writeRecord(SESSION_ID, () => ({
      kind: 'report',
      mission: 'debugger',
      title: 'Revised',
      summary: 'Revised report',
      record: report.record,
      sourceRefs: report.manifest.sourceRefs,
      supersedes: reportRef.artifactId,
      status: 'ready',
    }));
    const superseded = await read(visual.manifest.artifactId);
    expect(superseded.ok && superseded.visualReport?.reportCurrent).toBe(false);
  });

  it('lays out tabs and collapsibles as written and resolves the value table against its baseline', async () => {
    const { record, write, read } = await setup();
    const visual = await write(
      record([], {
        surface: {
          root: 'page',
          components: [
            {
              id: 'page',
              type: 'tabs',
              style: 'segmented',
              tabs: [
                { label: 'Frame', child: 'frame' },
                { label: 'More', child: 'more' },
              ],
            },
            gpuStat,
            { id: 'frame', type: 'grid', columns: 2, children: ['gpu', 'states'] },
            { id: 'more', type: 'collapsible', title: 'Detail', children: ['detail'] },
            { id: 'detail', type: 'heading', text: 'Nothing else' },
            {
              id: 'states',
              type: 'valueTable',
              title: 'States',
              columns: ['Baseline', 'Variant'],
              baseline: 0,
              rows: [{ label: 'GPU', cells: [gpuTime, gpuTime] }],
            },
          ],
        },
      }),
    );
    const own = await read(visual.manifest.artifactId);
    expect(own.ok && own.visualReport?.surface.nodes).toMatchObject({
      page: { type: 'tabs', style: 'segmented' },
      more: { type: 'collapsible', open: false },
      states: { rows: [{ label: 'GPU', cells: [{ unchanged: false }, { unchanged: true }] }] },
    });
  });

  it('resolves GPU components from the cited records: graph basis, lifetime accesses, timing order, capture alignment', async () => {
    const { record, write, read, service } = await setup();
    const pointer = (path: string) => ({ evidenceId: 'ev-1', artifact: RESULT_URI, pointer: path });
    await writeDraft(service, 'world_state', { ...baselineWorld('ws-other'), captureRef: 'captures/other.rdc' });
    const captures = [
      { label: 'Sample', worldStateId: 'ws-baseline' },
      { label: 'Other', worldStateId: 'ws-other' },
    ];
    const visual = await write(
      record([
        { id: 'claim', type: 'claim', claimId: 'claim-obs' },
        {
          id: 'graph',
          type: 'passGraph',
          title: 'Frame graph',
          nodes: [
            { id: 'shadow', label: 'Shadow', cites: { claimId: 'claim-obs' } },
            { id: 'main', label: 'Main', cites: { evidenceId: 'ev-1' } },
          ],
          edges: [{ from: 'shadow', to: 'main', cites: { evidenceId: 'ev-1' } }],
        },
        {
          id: 'lifetime',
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
          id: 'timing',
          type: 'gpuTiming',
          title: 'Pass time',
          source: { from: 'rows', rows: eventRows, category: 'name', duration: 'duration' },
        },
        {
          id: 'shader',
          type: 'shaderDiff',
          title: 'Shadow PS',
          before: pointer('/result/shader/before'),
          after: pointer('/result/shader/after'),
        },
        {
          id: 'align',
          type: 'captureAlignment',
          title: 'Across captures',
          captures,
          rows: [{ axis: 'Present color', cells: [{ claimId: 'claim-obs' }, null] }],
        },
      ]),
    );
    const own = await read(visual.manifest.artifactId);
    const nodes = own.ok ? own.visualReport!.surface.nodes : {};
    expect(['claim', 'graph', 'lifetime', 'timing', 'shader', 'align'].map((id) => nodes[id])).toEqual([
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

    await expect(
      async () =>
        await write(
          record([
            {
              id: 'graph',
              type: 'passGraph',
              title: 'Graph',
              nodes: [
                { id: 'a', label: 'A', cites: { claimId: 'claim-obs' } },
                { id: 'c', label: 'C', cites: { claimId: 'claim-obs' } },
              ],
              edges: [{ from: 'a', to: 'b', cites: { evidenceId: 'ev-1' } }],
            },
            {
              id: 'shader',
              type: 'shaderDiff',
              title: 'Same',
              before: pointer('/result/shader/before'),
              after: pointer('/result/shader/before'),
            },
            {
              id: 'align',
              type: 'captureAlignment',
              title: 'Other capture',
              captures,
              rows: [{ axis: 'Present color', cells: [null, { claimId: 'claim-obs' }] }],
            },
          ]),
        ),
    ).rejects.toThrow(
      expect.objectContaining({
        message: expect.stringMatching(
          /components\/graph: edge 0 joins "a" → "b"[\s\S]*components\/shader: before and after are the same text[\s\S]*components\/align: rows\/0\/cells\/1: claim claim-obs is about captures\/sample.rdc, not Other/,
        ),
      }),
    );
  });

  it('points only through own properties with RFC 6901 escapes and refuses a result truncated when recorded', async () => {
    const { resolver } = await setup();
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

/** A chat surface of these components one under another. */
const chat = (components: SurfaceComponent[]) => ({
  root: 'answer',
  components: [{ id: 'answer', type: 'stack', children: components.map((component) => component.id) }, ...components],
});

const rejection = async (write: () => Promise<unknown>): Promise<readonly string[]> => {
  try {
    await write();
  } catch (error) {
    if (error instanceof ChatSurfaceRejected) return error.problems;
    throw error;
  }
  throw new Error('the surface was written');
};

const gpuResult = { from: 'toolOutput', toolOutput: RESULT_URI, pointer: '/result/frame/gpu_ms' } as const;

describe('chat surfaces', () => {
  it('restricts delegated bindings and keeps a child answer readable after its grant closes', async () => {
    const { resolver, deps } = await setup();
    const child = subagentScopeId(SESSION_ID, 'demo');
    const spec = chat([{ id: 'gpu', type: 'stat', label: 'GPU', value: gpuResult }]);
    const empty = grantDelegatedArtifactAccess(child, SESSION_ID, [], [], resolver);
    try {
      await expect(writeChatSurface(child, spec, deps)).rejects.toThrow(ChatSurfaceRejected);
    } finally {
      empty();
    }
    const release = grantDelegatedArtifactAccess(child, SESSION_ID, [RESULT_URI], [], resolver);
    const { link } = await writeChatSurface(child, spec, deps).finally(release);
    expect(await readChatSurface(SESSION_ID, link, deps)).toMatchObject({
      ok: true,
      surface: { nodes: { gpu: { value: { value: 4.25 } } } },
    });
    await expect(writeChatSurface(child, spec, deps)).rejects.toThrow();
  });
  it('pins the measured input of a what-if model and rejects property access', async () => {
    const { deps } = await setup();
    const model = {
      id: 'sim',
      type: 'simulation',
      title: 'Example',
      inputs: { base: gpuResult },
      controls: [{ name: 'scale', min: 0.5, max: 2, step: 0.1, initial: 1, label: 'Scale' }],
      series: [{ label: 'Estimate', expression: 'base * scale ** 2' }],
    } as const;
    const { link } = await writeChatSurface(SESSION_ID, { root: 'sim', components: [model] }, deps);
    expect(await readChatSurface(SESSION_ID, link, deps)).toMatchObject({
      ok: true,
      surface: { nodes: { sim: { inputs: { base: { value: 4.25 } } } } },
    });
    await expect(
      writeChatSurface(
        SESSION_ID,
        { root: 'sim', components: [{ ...model, series: [{ label: 'bad', expression: 'base.constructor' }] }] },
        deps,
      ),
    ).rejects.toThrow(ChatSurfaceRejected);
  });
  it('round-trips a workspace usage action in a chat surface', async () => {
    const { deps } = await setup();
    const usage = {
      id: 'usage',
      type: 'actions',
      items: [{ label: 'Usage', action: { type: 'openUsageReport' } }],
    } satisfies SurfaceComponent;
    const { link } = await writeChatSurface(SESSION_ID, chat([usage]), deps);
    const read = await readChatSurface(SESSION_ID, link, deps);
    if (!read.ok) throw new Error(read.error);
    expect(read.surface.nodes.usage).toEqual({ type: 'actions', items: usage.items });
  });

  it('renders diagrams and headings in answers and still refuses an unknown component', async () => {
    const { deps } = await setup();
    const { link } = await writeChatSurface(
      SESSION_ID,
      chat([
        { id: 'flow', type: 'diagram', title: 'Flow', mermaid: 'graph TD; a-->b' },
        { id: 'title', type: 'heading', text: 'Title' },
      ]),
      deps,
    );
    expect(await readChatSurface(SESSION_ID, link, deps)).toMatchObject({
      ok: true,
      surface: { nodes: { flow: { type: 'diagram' }, title: { text: 'Title' } } },
    });
    await expect(
      writeChatSurface(SESSION_ID, { root: 'x', components: [{ id: 'x', type: 'iframe' }] }, deps),
    ).rejects.toThrow(ChatSurfaceRejected);
  });
  it('reports every binding that does not resolve and stores nothing', async () => {
    const { deps, resolver } = await setup();
    const problems = await rejection(
      async () =>
        await writeChatSurface(
          SESSION_ID,
          chat([
            { id: 'gone', type: 'stat', label: 'Gone', value: { ...gpuTime, evidenceId: 'ev-gone' } },
            { id: 'missing', type: 'stat', label: 'Missing', value: { ...gpuResult, pointer: '/result/nothing' } },
          ]),
          deps,
        ),
    );
    expect(problems).toEqual([
      expect.stringMatching(/components\/gone.*evidence ev-gone is not part of the session/),
      expect.stringMatching(/components\/missing.*\/result\/nothing/),
    ]);
    expect(resolver.list(SESSION_ID, 'surfaces')).toEqual([]);
  });

  it('stores the checked spec content-addressed, each tool result pinned to its bytes', async () => {
    const { deps, resolver, written } = await setup();
    const { link, echo } = await writeChatSurface(
      SESSION_ID,
      chat([{ id: 'gpu', type: 'stat', label: 'GPU frame', value: gpuResult, format: 'milliseconds' }]),
      deps,
    );
    const target = parseSurfaceLink(link)!;
    const bytes = fs.readFileSync(resolver.resolve(SESSION_ID, `session://surfaces/${target.name}.json`).absolutePath);
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(target.contentHash);
    expect(JSON.parse(bytes.toString('utf8'))).toMatchObject({
      components: [{ id: 'answer' }, { id: 'gpu', value: { ...gpuResult, expectedHash: `sha256:${written.hash}` } }],
    });
    expect(echo).toEqual([expect.objectContaining({ path: 'components/gpu', value: '4.25 milliseconds' })]);
  });

  it('binds a visual report to tool results only through the Evidence it cites', async () => {
    const { record, write } = await setup();
    await expect(
      async () =>
        await write(
          record([{ id: 'gpu', type: 'stat', label: 'GPU frame', value: gpuResult, format: 'milliseconds' }]),
        ),
    ).rejects.toThrow(/the report binds tool results through the Evidence records it cites/);
  });

  it('reads again against the session: changed bytes do not read, and a superseded Evidence fails only its node', async () => {
    const { deps, resolver, service, evidence } = await setup();
    const { link } = await writeChatSurface(
      SESSION_ID,
      chat([
        { id: 'cited', type: 'stat', label: 'Cited', value: gpuTime },
        { id: 'direct', type: 'stat', label: 'Direct', value: gpuResult },
      ]),
      deps,
    );
    const other = resolver.write(SESSION_ID, 'session://tool-outputs/gpu-call-2.json', toolResult({ result: 1 }, []), {
      mimeType: 'application/json',
    });
    await writeDraft(
      service,
      'evidence',
      evidenceOf('ws-baseline', { uri: 'session://tool-outputs/gpu-call-2.json', hash: `sha256:${other.hash}` }),
      { supersedes: evidence.manifest.artifactId },
    );
    const read = await readChatSurface(SESSION_ID, link, deps);
    if (!read.ok) throw new Error(read.error);
    expect(read.surface.nodes.cited).toMatchObject({ type: 'unreadable' });
    expect(read.surface.nodes.direct).toMatchObject({ type: 'stat' });

    const target = parseSurfaceLink(link)!;
    resolver.write(SESSION_ID, `session://surfaces/${target.name}.json`, Buffer.from('{}'), {
      mimeType: 'application/json',
    });
    expect(await readChatSurface(SESSION_ID, link, deps)).toMatchObject({ ok: false, status: 'hash-mismatch' });
  });
});
