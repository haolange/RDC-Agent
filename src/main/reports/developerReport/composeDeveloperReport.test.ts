import { expect, it } from 'vitest';
import { composeDeveloperReport } from './composeDeveloperReport';
import type { DeveloperReportInput } from './developerReportTypes';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';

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
          unit: 'microseconds',
          rows: [
            { eventId: 12, values: { baseline: 4, variant: 2, restored: 4 } },
            { eventId: 18, values: { baseline: null, variant: 1, restored: null } },
          ],
        },
        unreadableReceipts: 0,
      },
    ],
    evidence: [],
  },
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
