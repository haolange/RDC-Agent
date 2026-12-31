import { expect, it } from 'vitest';
import { gpuFailureQuarantines } from './gpuQuarantineDecision';
import { parseGpuNativeResult } from './GpuNativeProtocol';

/** A failure envelope as GPU Tool answers a call whose process did not reply normally. */
function failureOf(operation: string, code: string): unknown {
  try {
    parseGpuNativeResult({
      exitCode: 1,
      stdout: JSON.stringify({
        schema_version: '3.0.0',
        result_kind: operation,
        ok: false,
        error: { code, category: 'runtime', message: code, details: {} },
      }),
      stderr: '',
      duration_ms: 1,
    });
  } catch (error) {
    return error;
  }
  throw new Error('expected a native failure');
}
const diff = { name: 'artifact.diff_images', effects: ['artifact_write'], backends: [] as string[] };
const read = { name: 'texture.get_pixel_history', effects: [] as string[], backends: ['renderdoc'] };
const decide = (definition: typeof diff, code: string) =>
  gpuFailureQuarantines({
    phase: 'native',
    definition,
    error: failureOf(definition.name, code),
    aborted: false,
    cancellation: undefined,
  });

it.each(['worker_stuck', 'worker_lost', 'worker_request_failed', 'worker_unavailable'])(
  'keeps the replay when the tools worker fails with %s, and not when the replay worker does',
  (code) => {
    expect(decide(diff, code)).toBe(false);
    expect(decide(read, code)).toBe(true);
  },
);

it('quarantines when the daemon itself is lost, whichever worker the operation used', () => {
  expect(decide(diff, 'daemon_lost')).toBe(true);
});

it.each([
  ['tools', false],
  ['renderdoc', true],
] as const)('reads which worker a cancel terminated: %s', (name, quarantines) => {
  expect(
    gpuFailureQuarantines({
      phase: 'native',
      definition: diff,
      error: new Error('aborted'),
      aborted: true,
      cancellation: {
        status: 'settled',
        outcome: 'terminated',
        traceId: 't',
        settledAtMs: 1,
        workerExit: { name, pid: 1, startGeneration: 'g', reason: 'cancel_unsettled', exitConfirmed: true },
      },
    }),
  ).toBe(quarantines);
});
