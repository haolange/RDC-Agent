import { expect, it } from 'vitest';
import { composeDeveloperReport } from './composeDeveloperReport';
import type { DeveloperReportInput } from './developerReportTypes';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { ChartView } from '@shared/types/presentationBlocks';

const hashOf = (letter: string) => `sha256:${letter.repeat(64)}`;

const experiment: ExperimentRecord = {
  experimentId: 'exp-1',
  hypothesisClaimId: 'claim-a',
  intervention: { type: 'Halve the shadow cascade count', payload: {} },
  baselineWorldStateId: 'ws-b',
  variantWorldStateId: 'ws-v',
  restoredWorldStateId: 'ws-r',
  controlledVariables: ['resolution'],
  changedVariables: ['cascadeCount'],
  metrics: [],
  protocol: { kind: 'A-B-A', warmup: 3, noiseThreshold: 0.05 },
  result: { summary: 'Shadow pass cost halved', accepted: true },
  rollback: { executed: true, baselineRestored: true, verifyEvidenceIds: [] },
  status: 'rolled_back',
};

const input: DeveloperReportInput = {
  language: 'zh-CN',
  generatedAt: '2026-12-05T00:00:00.000Z',
  report: {
    manifest: {
      artifactId: 'report-1',
      mission: 'optimizer',
      kind: 'report',
      status: 'draft',
      title: 'Shadow cost',
      summary: '',
      contentRef: 'record.json',
      sourceRefs: [],
      contentHash: hashOf('c'),
      recordType: 'InvestigationReport',
      createdAt: '2026-12-05T00:00:00.000Z',
    },
    record: {
      title: 'Shadow cost',
      mission: 'optimizer',
      summary: '',
      claimIds: [],
      evidenceIds: [],
      experimentIds: ['exp-1', 'exp-gone'],
    },
    contentHash: hashOf('c'),
  },
  resolved: {
    claims: [],
    experiments: [experiment],
    evidence: [],
    missing: { claims: 0, experiments: 1, evidence: 0 },
  },
  figures: {
    experiments: [
      {
        experimentId: 'exp-1',
        phases: {
          baseline: 'verified',
          intervention: 'verified',
          variant: 'verified',
          rollback: 'verified',
          restored: 'invalid',
        },
        images: [
          {
            uri: 'session://tool-outputs/before.png',
            expectedHash: hashOf('a'),
            phase: 'baseline',
            visualRole: 'before',
          },
          { uri: 'session://tool-outputs/after.png', expectedHash: hashOf('b'), phase: 'variant', visualRole: 'after' },
        ],
        measurement: {
          method: 'event_durations',
          unit: 'seconds',
          rows: [
            { eventId: 12, values: { baseline: 4e-6, variant: 2e-6, restored: 4e-6 } },
            { eventId: 18, values: { baseline: null, variant: 1e-6, restored: null } },
          ],
        },
        unreadableReceipts: 0,
      },
    ],
    evidence: [],
  },
  visualReport: null,
  worldStates: [],
  missingWorldStates: 0,
  challenges: [],
  checkpoint: null,
  plan: null,
  tasks: null,
  records: [],
  images: new Map([['a'.repeat(64), { extension: 'png' }]]),
};

it('writes figures from the records, marks what no longer verifies and states every sourceless chapter', () => {
  const { markdown, assets } = composeDeveloperReport(input);
  const chapter = (title: string) => markdown.split(`## ${title}\n\n`)[1]!.split('\n## ')[0]!;

  const experiments = chapter('实验');
  expect(experiments).toContain('| 恢复 | 无效 |');
  expect(experiments).toContain('| 12 | 4 µs | 2 µs | 4 µs | −50% |');
  expect(experiments).toContain('| 18 | — | 1 µs | — | — |');
  expect(experiments).toContain(`![之前](assets/${'a'.repeat(16)}.png)`);
  expect(experiments).toContain('*之后*: 图像不可读');
  expect(experiments).toContain('有 1 个引用的实验已读不到。');
  expect(assets).toEqual([
    { path: `assets/${'a'.repeat(16)}.png`, uri: 'session://tool-outputs/before.png', expectedHash: hashOf('a') },
  ]);

  expect(chapter('测量与收益')).toContain('| `exp-1` | Draw 耗时 | 4 µs | 2 µs | −50% | 是 |');
  expect(chapter('任务时间线')).toBe('任务记录读取失败。\n');
  for (const title of ['结论', '证据说明', '验证覆盖', '局限', '输入与环境', '证据', '论断', '质疑'])
    expect(chapter(title).trim()).toBe('未记录');
});

it('lays out the visual report as Markdown in tree order: values, chart data as a table, titled groups as headings', () => {
  const chart: ChartView = {
    kind: 'bar',
    format: 'microseconds',
    categories: ['Draw 12'],
    series: [
      { id: 'baseline', label: '', role: 'baseline', values: [4] },
      { id: 'variant', label: '', role: 'variant', values: [null] },
    ],
  };
  const { markdown } = composeDeveloperReport({
    ...input,
    language: 'en',
    visualReport: {
      artifactId: 'visual-1',
      contentHash: hashOf('d'),
      title: 'Cascades',
      mission: 'optimizer',
      report: { artifactId: 'report-1', expectedHash: hashOf('c') },
      reportCurrent: true,
      highlights: ['frame'],
      surface: {
        kind: 'canvas',
        root: 'page',
        nodes: {
          page: { type: 'stack', children: ['frame', 'draws', 'views'] },
          frame: {
            type: 'stat',
            label: 'Median frame',
            value: { value: 16.4, format: 'milliseconds' },
            compareTo: { value: 21.25, format: 'milliseconds' },
          },
          draws: { type: 'card', title: 'Draws', children: ['cost', 'passes', 'gone', 'graph'] },
          cost: { type: 'chart', title: 'Draw cost', chart },
          passes: { type: 'diagram', title: 'Passes', mermaid: 'graph LR; A-->B' },
          gone: { type: 'unreadable', reason: 'evidence ev-1 is not part of the report' },
          graph: {
            type: 'passGraph',
            title: 'Frame graph',
            nodes: [
              { id: 'shadow', label: 'Shadow "cascades"', basis: 'observed' },
              { id: 'main', label: 'Main', basis: 'inferred' },
            ],
            edges: [{ from: 'shadow', to: 'main', basis: 'inferred' }],
          },
          views: {
            type: 'tabs',
            style: 'tabs',
            tabs: [
              { label: 'Saved', child: 'saved' },
              { label: 'States', child: 'states' },
            ],
          },
          saved: {
            type: 'text',
            markdown: 'Saves {saved} a frame.',
            values: { saved: { value: 4.85, format: 'milliseconds' } },
          },
          states: {
            type: 'valueTable',
            title: 'States',
            columns: ['Baseline', 'Variant'],
            rows: [
              {
                label: 'Frame',
                cells: [
                  { value: { value: 21.25, format: 'milliseconds' }, unchanged: false },
                  { value: { value: 21.25, format: 'milliseconds' }, unchanged: true },
                ],
              },
            ],
          },
        },
      },
    },
  });
  const figures = markdown.split('## Figures\n\n')[1]!.split('\n## ')[0]!;
  const order = [
    '**Median frame**',
    '### Draws',
    '**Draw cost**',
    '**Passes**',
    'no longer resolves',
    'flowchart TD',
    '### Saved',
    'Saves 4.85 ms a frame.',
    '### States',
  ];
  expect(order.map((text) => figures.indexOf(text))).toEqual(
    [...order.map((text) => figures.indexOf(text))].sort((a, b) => a - b),
  );
  expect(figures).toContain('- **Median frame**: 21.25 ms → 16.4 ms');
  expect(figures).toContain('|  | Baseline | Variant |\n| --- | --- | --- |\n| Draw 12 | 4 µs | — |');
  expect(figures).toContain('**Passes** (schematic)\n\n```mermaid\ngraph LR; A-->B\n```');
  expect(figures).toContain(
    '```mermaid\nflowchart TD\n  n0["Shadow #quot;cascades#quot;"]\n  n1(["Main"])\n  n0 -.-> n1\n```',
  );
  expect(figures).toContain(
    '*Component `components/gone` no longer resolves: evidence ev-1 is not part of the report*',
  );
  expect(figures).toContain('| Frame | 21.25 ms | unchanged |');
});

it('renders waivedChecks in a dedicated chapter separate from Verification coverage', () => {
  const withWaived = {
    ...input,
    report: {
      ...input.report,
      record: {
        ...input.report.record,
        waivedChecks: [
          {
            check: 'independent_verifier',
            reason: 'User directed stopping with localization only',
            userMessageId: 'msg-stop-1',
          },
        ],
      },
    },
  };
  const { markdown } = composeDeveloperReport(withWaived);
  expect(markdown).toContain('## 用户豁免项（未经核验）');
  expect(markdown).toContain(
    '| `independent_verifier` | User directed stopping with localization only | `msg-stop-1` |',
  );
  const verificationSection = markdown.split('## 验证覆盖\n\n')[1]!.split('\n## ')[0]!;
  expect(verificationSection).not.toContain('independent_verifier');
});
