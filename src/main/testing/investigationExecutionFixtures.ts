import { GpuExecutionReceipts, type GpuExecutionReceipt } from '../gpu-tool/GpuExecutionReceipts';
import { gpuDigest } from '../gpu-tool/GpuOperationCatalog';
import { eventMetricResult } from './gpuMetricFixtures';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';

/** Signed fixture results model a successful native A-B-A; never a production evidence source. */
export function executionReceiptFixtures(sessionId: string, experimentId: string): GpuExecutionReceipt[] {
  return ['baseline', 'intervention', 'variant', 'rollback', 'restored'].map((phase, index) => {
    const operation =
      phase === 'intervention'
        ? 'shader.edit_and_replace'
        : phase === 'rollback'
          ? 'shader.revert_replacement'
          : 'metric.get_event_durations';
    const args: Record<string, unknown> = {
      session_id: 'replay-fixture',
      ...(phase === 'rollback' ? { replacement_id: 'replacement-fixture' } : {}),
    };
    const result: Record<string, unknown> =
      phase === 'intervention'
        ? { replacement_id: 'replacement-fixture' }
        : phase === 'rollback'
          ? { replacement_id: 'replacement-fixture', reverted: true }
          : eventMetricResult({ durations: [[11, 2e-6]] });
    return {
      sessionId,
      projectId: 'project-fixture',
      turnId: 'turn-fixture',
      toolCallId: phase,
      experimentId,
      contextId: 'context-fixture',
      leaseVersion: 1,
      replaySessionId: 'replay-fixture',
      definitionsFingerprint: 'a'.repeat(64),
      processIdentity: {
        status: 'available',
        daemon: { pid: 31, start_generation: 'windows-filetime:100' },
        worker: { pid: 32, start_generation: 'windows-filetime:200' },
      },
      evidence:
        phase === 'intervention'
          ? { kind: 'intervention', replacementId: 'replacement-fixture' }
          : phase === 'rollback'
            ? { kind: 'rollback', replacementId: 'replacement-fixture' }
            : { kind: 'measurement', method: 'event_durations', conditionsFingerprint: 'b'.repeat(64), values: [2e-6] },
      operation,
      args,
      argsFingerprint: gpuDigest(args),
      result,
      resultHash: gpuDigest(result),
      startedAt: index * 10,
      completedAt: index * 10 + 1,
      exitCode: 0,
    };
  });
}
export function seedExecutionEvidence(
  store: GpuExecutionReceipts,
  sessionId: string,
  experimentId: string,
  transform?: (records: GpuExecutionReceipt[]) => void,
): NonNullable<ExperimentRecord['executionEvidence']> {
  const records = executionReceiptFixtures(sessionId, experimentId);
  transform?.(records);
  const [baseline, intervention, variant, rollback, restored] = records.map((record) => store.write(record));
  return { baseline, intervention, variant, rollback, restored };
}
