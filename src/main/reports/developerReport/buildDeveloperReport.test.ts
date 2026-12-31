import { strFromU8, unzipSync } from 'fflate';
import { expect, it } from 'vitest';
import { GpuExecutionReceipts } from '../../gpu-tool/GpuExecutionReceipts';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  observedClaim,
  sampleChallenge,
  sampleCheckpoint,
  seedNote,
  writeDraft,
  writeReadyReport,
} from '../../testing/investigationTestFixtures';
import { buildDeveloperReport } from './buildDeveloperReport';
import type { TaskExecutionRecord, TaskRecord } from '../../agent-runtime/tasks/TaskContracts';

const task = { id: 'task-1', subject: 'Trace the magenta pixel', status: 'completed', createdAt: 1_000 } as TaskRecord;
const execution = {
  id: 'exec-1',
  taskId: 'task-1',
  mode: 'direct',
  createdAt: 2_000,
  settledAt: 67_000,
  result: { disposition: 'completed', summary: 'First bad draw found', outputs: {} },
} as unknown as TaskExecutionRecord;

it('exports a ready report as a zip whose report.md is composed from the session records', async () => {
  const { resolver, service } = createInvestigationHarness();
  const mission = { mission: 'analyzer' } as const;
  await writeDraft(service, 'world_state', baselineWorld('ws-baseline'), mission);
  await writeDraft(service, 'checkpoint', sampleCheckpoint({ currentWorldStateId: 'ws-baseline' }), mission);
  await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), mission);
  const claim = await writeDraft(service, 'claim', observedClaim('ws-baseline'), mission);
  await writeDraft(service, 'challenge', sampleChallenge({ targetId: 'claim-obs' }), mission);
  const report = await writeReadyReport(service, { mission: 'analyzer', source: claim, claimIds: ['claim-obs'] });

  const built = await buildDeveloperReport(
    {
      sessionId: SESSION_ID,
      artifactId: report.manifest.artifactId,
      expectedHash: report.contentHash,
      language: 'en',
      generatedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      investigation: service,
      figures: { resolver, receipts: new GpuExecutionReceipts(resolver, () => 'test-receipt-key') },
      approvedOffer: () => null,
      readPlan: () => '',
      readTasks: async () => ({ tasks: [task], executions: [execution] }),
    },
  );

  const markdown = strFromU8(unzipSync(built.zip)['report.md']!);
  const chapter = (title: string) => markdown.split(`## ${title}\n\n`)[1]!.split('\n## ')[0]!;
  expect(chapter('Goal and plan')).toContain('Locate the first bad event and a qualifying counterfactual.');
  expect(chapter('Goal and plan')).toContain('### Plan\n\nNot recorded');
  expect(chapter('Input and environment')).toContain('vk / adreno / device-0');
  expect(chapter('Task timeline')).toContain('| T+00:00 | 1m 05s | Trace the magenta pixel |');
  expect(chapter('Conclusion')).toBe('Projected conclusion with explicit limitations.\n');
  expect(chapter('Evidence')).toContain('### ev-1');
  expect(chapter('Challenges')).toContain('`claim` `claim-obs`');
  expect(chapter('Artifact index')).toContain(`| \`report\` | \`${report.manifest.artifactId}\` |`);
  expect(chapter('Artifact index')).toContain(`| \`claim\` | \`claim-obs\` | \`${claim.manifest.artifactId}\` |`);
});
