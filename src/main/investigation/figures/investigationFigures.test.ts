import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eventMetricResult } from '../../testing/gpuMetricFixtures';
import { GpuExecutionReceipts } from '../../gpu-tool/GpuExecutionReceipts';
import { gpuDigest } from '../../gpu-tool/GpuOperationCatalog';
import { createInvestigationHarness, recordedExperiment, SESSION_ID } from '../../testing/investigationTestFixtures';
import { executionReceiptFixtures, seedExecutionEvidence } from '../../testing/investigationExecutionFixtures';
import { figuresForRecord } from './investigationFigures';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';

const PNG = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9X8AAAAASUVORK5CYII=',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
];

function setup() {
  const { resolver } = createInvestigationHarness();
  const receipts = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
  const images = PNG.map((base64) => {
    const bytes = Buffer.from(base64, 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex');
    resolver.write(SESSION_ID, `session://tool-outputs/image-${hash}.png`, bytes, { mimeType: 'image/png' });
    return { uri: `session://tool-outputs/image-${hash}.png`, hash };
  });
  const experiment = recordedExperiment({
    experimentId: 'exp-1',
    hypothesisClaimId: 'claim-1',
    baselineWorldStateId: 'ws-a',
    variantWorldStateId: 'ws-b',
    restoredWorldStateId: 'ws-a2',
    verifyEvidenceIds: [],
  });
  const figures = (record: ExperimentRecord) =>
    figuresForRecord({ resolver, receipts, currentEvidence: () => [] }, SESSION_ID, 'experiment', record)!
      .experiments[0]!;
  return { receipts, images, experiment, figures };
}

describe('investigation figures', () => {
  it('labels images by the signed measurement whose bytes they are, and the diff by its named role', () => {
    const { receipts, images, experiment, figures } = setup();
    const measured = [images[0]!, images[1]!, images[2]!];
    experiment.executionEvidence = seedExecutionEvidence(receipts, SESSION_ID, 'exp-1', (rows) => {
      for (const [index, row] of [rows[0]!, rows[2]!, rows[4]!].entries()) {
        row.evidence = {
          kind: 'measurement',
          method: 'image',
          conditionsFingerprint: 'c'.repeat(64),
          values: { sha256: measured[index]!.hash, bytes: 70 },
        };
      }
    });
    experiment.visualValidation = { before: images[0]!.uri, after: images[1]!.uri, diff: images[3]!.uri };
    const figure = figures(experiment);
    expect(Object.values(figure.phases)).toEqual(['verified', 'verified', 'verified', 'verified', 'verified']);
    expect(figure.images.map((image) => [image.phase, image.visualRole])).toEqual([
      ['baseline', 'before'],
      ['variant', 'after'],
      [null, 'diff'],
    ]);
    expect(figure.measurement).toBeUndefined();
  });

  it('aligns event durations across phases by draw, null where a phase did not sample the draw', () => {
    const { receipts, experiment, figures } = setup();
    experiment.executionEvidence = seedExecutionEvidence(receipts, SESSION_ID, 'exp-1', (rows) => {
      // The variant skipped draw 30 and added draw 18; values follow draw order, as the receipt writes them.
      const phases = [
        { draws: [12, 30], durations: [4, 3] },
        { draws: [12, 18], durations: [2, 1] },
        { draws: [12, 30], durations: [4, 2.5] },
      ];
      for (const [index, row] of [rows[0]!, rows[2]!, rows[4]!].entries()) {
        const { draws, durations } = phases[index]!;
        row.result = eventMetricResult({ durations: [...draws].reverse().map((eventId) => [eventId, 0] as const) });
        row.resultHash = gpuDigest(row.result);
        row.evidence = {
          kind: 'measurement',
          method: 'event_durations',
          conditionsFingerprint: 'b'.repeat(64),
          values: durations,
        };
      }
    });
    const { measurement } = figures(experiment);
    expect(measurement).toEqual({
      method: 'event_durations',
      unit: 'seconds',
      rows: [
        { eventId: 12, values: { baseline: 4, variant: 2, restored: 4 } },
        { eventId: 18, values: { baseline: null, variant: 1, restored: null } },
        { eventId: 30, values: { baseline: 3, variant: null, restored: 2.5 } },
      ],
    });
  });

  it('marks a receipt that no longer verifies invalid without failing the other phases', () => {
    const { receipts, experiment, figures } = setup();
    const refs = seedExecutionEvidence(receipts, SESSION_ID, 'exp-1');
    experiment.executionEvidence = { ...refs, variant: { ...refs.variant, expectedHash: `sha256:${'0'.repeat(64)}` } };
    const figure = figures(experiment);
    expect(figure.phases).toEqual({
      baseline: 'verified',
      intervention: 'verified',
      variant: 'invalid',
      rollback: 'verified',
      restored: 'verified',
    });
    expect(figure.measurement).toBeUndefined();
  });

  it('lights a running experiments phases from the signed calls made so far', () => {
    const { receipts, experiment, figures } = setup();
    const [baseline, intervention] = executionReceiptFixtures(SESSION_ID, 'exp-1');
    receipts.write(baseline!);
    receipts.write(intervention!);
    const running = { ...experiment, status: 'running' as const };
    delete running.executionEvidence;
    expect(figures(running).phases).toEqual({
      baseline: 'verified',
      intervention: 'verified',
      variant: 'missing',
      rollback: 'missing',
      restored: 'missing',
    });
  });
});
