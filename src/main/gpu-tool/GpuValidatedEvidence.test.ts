import { expect, it } from 'vitest';
import { CAPTURE_SHA256_FIXTURE, eventMetricResult, frameMetricResult } from '../testing/gpuMetricFixtures';
import { assertMeasurementInputs, validateExecutionEvidence, verifyRollbackIdentity } from './GpuValidatedEvidence';
import type { GpuOperationDefinition } from './GpuOperationCatalog';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';
const operation = (name: string) => ({ name, evidence_kind: 'measurement' }) as GpuOperationDefinition;
const durations = operation('metric.get_event_durations');
const context = { captureSha256: CAPTURE_SHA256_FIXTURE } as ToolExecutionContext & { captureSha256: string };
const sign = (name: string, result: Record<string, unknown>, args: Record<string, unknown> = {}) =>
  validateExecutionEvidence(operation(name), args, result, context, 'owned', 'experiment');

it.each([
  eventMetricResult({ durations: [] }),
  eventMetricResult({ durations: [[1, -1]] }),
  eventMetricResult({ durations: [[1, Infinity]] }),
  eventMetricResult({ durations: [[1, 3]], warmup: 2 }),
  eventMetricResult({
    durations: [
      [1, 3],
      [1, 4],
    ],
  }),
  eventMetricResult({ durations: [[1, 3]], replacementIds: ['unverified'] }),
  eventMetricResult({ counters: { 'renderdoc:9': [[1, 3]] } }),
  { duration_ms: 0 },
])('rejects unusable measurement %j', async (result) => {
  await expect(sign('metric.get_event_durations', result)).rejects.toThrow(/EVIDENCE_INVALID/);
});
it('refuses a measurement of another capture, or when the owning capture hash is unknown', async () => {
  for (const captureSha256 of ['d'.repeat(64), undefined]) {
    await expect(
      validateExecutionEvidence(
        durations,
        {},
        eventMetricResult({ durations: [[1, 3]] }),
        { captureSha256 } as ToolExecutionContext & { captureSha256?: string },
        'owned',
        'experiment',
      ),
    ).rejects.toThrow(/EVIDENCE_INVALID/);
  }
});
it('records sampling identity separately from measured values', async () => {
  const first = await sign('metric.get_event_durations', eventMetricResult({ durations: [[1, 3]] }));
  const changed = await sign('metric.get_event_durations', eventMetricResult({ durations: [[2, 3]] }));
  expect(first).toMatchObject({ kind: 'measurement', method: 'event_durations', values: [3] });
  expect(first).not.toEqual(changed);
});
it('signs one value per draw and metric for sampled counters', async () => {
  const signed = await sign(
    'metric.sample',
    eventMetricResult({
      counters: {
        'renderdoc:9': [
          [2, 20],
          [1, 10],
        ],
        'renderdoc:8': [[1, 7]],
      },
    }),
  );
  expect(signed).toMatchObject({ method: 'counters', values: [7, 10, 20] });
});
it('requires a host-verified active replacement matching context and experiment before signing rollback', async () => {
  const intervention = { evidence_kind: 'intervention' } as GpuOperationDefinition;
  const rollback = { evidence_kind: 'rollback' } as GpuOperationDefinition;
  expect(() => verifyRollbackIdentity(rollback, { replacement_id: 'r' }, 'owned', 'e', [])).toThrow();
  await expect(
    validateExecutionEvidence(intervention, {}, { replacement_id: 'r', status: 'noop' }, context, 'owned', 'e'),
  ).rejects.toThrow();
  expect(
    await validateExecutionEvidence(
      intervention,
      {},
      {
        replacement_id: 'r',
        status: 'applied',
        resolved_event_id: 1,
        replacement: { replacement_id: 'r', status: 'applied' },
      },
      context,
      'owned',
      'e',
    ),
  ).toEqual({ kind: 'intervention', replacementId: 'r' });

  const active = [{ replacementId: 'r', contextId: 'owned', experimentId: 'e' }];
  expect(() => verifyRollbackIdentity(rollback, { replacement_id: 'r' }, 'foreign', 'e', active)).toThrow();
  expect(() => verifyRollbackIdentity(rollback, { replacement_id: 'r' }, 'owned', 'other-exp', active)).toThrow();
  await expect(
    validateExecutionEvidence(
      rollback,
      { replacement_id: 'r' },
      { replacement_id: 'r', reverted: false },
      context,
      'owned',
      'e',
      active,
    ),
  ).rejects.toThrow();
  expect(
    await validateExecutionEvidence(
      rollback,
      { replacement_id: 'r' },
      { replacement_id: 'r', reverted: true },
      context,
      'owned',
      'e',
      active,
    ),
  ).toEqual({ kind: 'rollback', replacementId: 'r' });
  expect(() => verifyRollbackIdentity(rollback, { replacement_id: 'r' }, 'owned', 'e', [])).toThrow();
});

const frameResult = frameMetricResult([0.001, 0.002]);
const frame = frameResult.measurements[0]!;
it('accepts full replay samples and binds method, capture, range and sampling conditions', async () => {
  const first = await sign('metric.get_frame_timing', frameResult, { samples: 2 });
  const changed = await sign('metric.get_frame_timing', frameMetricResult([0.001, 0.002], { warmup: 0 }), {
    samples: 2,
    warmup: 0,
  });
  expect(first).toMatchObject({ kind: 'measurement', method: 'frame_timing', values: [0.001, 0.002] });
  expect(first).not.toEqual(changed);
});
it.each([
  { ...frame, metric: { ...frame.metric, unit: 'milliseconds' } },
  { ...frame, metric: { ...frame.metric, unified: 'gpu_duration' } },
  { ...frame, method: 'sum_event_durations' },
  { ...frame, samples: [0, 0.1] },
  { ...frame, samples: [0.1] },
  { ...frame, range: { first_event_id: 2, last_event_id: 21 } },
])('rejects invalid frame evidence %j', async (measurement) => {
  await expect(
    sign('metric.get_frame_timing', { ...frameResult, measurements: [measurement] }, { samples: 2 }),
  ).rejects.toThrow(/EVIDENCE_INVALID/);
});
it('refuses an image measurement whose output path or format cannot be signed before the native call', () => {
  const image = {
    name: 'export.texture',
    evidence_kind: 'measurement',
    path_inputs: [{ name: 'output_path', access: 'write' }],
  } as GpuOperationDefinition;
  expect(() => assertMeasurementInputs(image, {})).toThrow(/args\.output_path must be a file path string/);
  expect(() => assertMeasurementInputs(image, { output_path: 'a.png', file_format: 'dds' })).toThrow(
    /args\.file_format "dds" cannot be signed.*png, jpg, jpeg, exr, hdr/,
  );
  expect(() => assertMeasurementInputs(image, { output_path: 'a.exr', file_format: 'EXR' })).not.toThrow();
  expect(() => assertMeasurementInputs({ ...durations, path_inputs: [] }, {})).not.toThrow();
});
