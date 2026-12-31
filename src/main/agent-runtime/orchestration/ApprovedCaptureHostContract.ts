import type { GpuLifecyclePoint, GpuLifecycleReceipt, GpuLifecycleReceipts } from '../../gpu-tool/GpuLifecycleReceipts';
import type { GpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import type { GpuComparisonOptions } from '../../gpu-tool/GpuCaptureComparison';
import type { GpuCaptureComparisonArgs } from '../../gpu-tool/GpuToolInput';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { TaskRuntimeEpoch } from '../tasks/taskExecutionSchemas';
import type { GpuRecoveryObservation } from '../../gpu-tool/GpuContextStatus';
import type { GpuRecoveryClassification } from '../../gpu-tool/GpuRecoveryClassification';
import type { GpuProcessIdentity } from '../../gpu-tool/GpuProcessIdentity';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

type Destination = { inputId: string; contentSha256: string; deviceId: string };
export type Prepared = { plan: EffectiveRuntimePlan; binding: GpuTurnBinding };
type ComparedInput = { inputId: string; fileName: string; contentSha256: string };
/** graph.diff_captures' own result; `left` is its session_id side and `right` its other_session_id side. */
export type CaptureComparison = {
  result: Record<string, unknown>;
  inputs: { left: ComparedInput; right: ComparedInput };
};
export type RecoveryFacts = {
  cause: { operation: string; argsFingerprint: string; code: string };
  observed: GpuRecoveryObservation;
  classification: GpuRecoveryClassification;
  /** Signed recovery attempts already made on this input, content and device. */
  attempts: number;
};
/** What the approved capture controller asks of the main process: every capture fact and change goes through it. */
export interface ApprovedCaptureHost {
  assertPlan(): void;
  /** The earliest unresolved signed baseline of this session and project, if any; `lease` keeps to that replay's. */
  pendingRecord(lease?: { contextId: string; leaseVersion: number }): ReturnType<GpuLifecycleReceipts['pending']>;
  /** The owning lease when it is quarantined: only recovery may act on it. */
  quarantinedContext(): { contextId: string; leaseVersion: number } | null;
  /** The session's replay is quarantined or failed into the error phase. */
  sessionFaulted(): boolean;
  /** Under this turn's lock: restores that unresolved baseline, or rebuilds the open faulted replay when it is null. */
  recoverSession(baseline: InvestigationContentRef | null): Promise<void>;
  /** The owning lease is still the replay `binding` froze: its context, version, capture and replay session. */
  bindingCurrent(binding: GpuTurnBinding): boolean;
  prepareReceipts(): void;
  /** Throws while children or experiments are open; in recovery mode it returns the open experiments instead. */
  quiescent(
    mode?: 'recovery',
  ): Promise<{ openExperiments: Array<{ experimentId: string; status: 'running' | 'polluted' }> }>;
  snapshot(binding: GpuTurnBinding, signal?: AbortSignal): Promise<GpuLifecyclePoint | null>;
  verifyDestination(destination: Destination): Promise<void>;
  /** Diffs `other` against the replay of `live`, which keeps its position; both inputs are re-verified by content. */
  compare(
    live: Destination,
    other: Destination,
    args: GpuCaptureComparisonArgs,
    binding: GpuTurnBinding,
    options: GpuComparisonOptions,
  ): Promise<CaptureComparison>;
  open(
    destination: Destination,
    binding: GpuTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
  ): Promise<void>;
  close(
    binding: GpuTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
  ): Promise<void>;
  restorePosition(point: GpuLifecyclePoint, binding: GpuTurnBinding, signal?: AbortSignal): Promise<void>;
  recoveryGuard(expectedRevision: number): () => void;
  joinRecoveryChild(signal?: AbortSignal): Promise<void>;
  inspectRecovery(point: GpuLifecyclePoint, binding: GpuTurnBinding, signal?: AbortSignal): Promise<RecoveryFacts>;
  /** `fault` is the classified process failure, so a silent daemon is stopped or an exited one closed without it. */
  reopenAfterFailure(
    destination: Destination,
    binding: GpuTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
    guard: () => void,
    fault: { classification: GpuRecoveryClassification; processes: GpuProcessIdentity },
  ): Promise<void>;
  reprepare(previous: Prepared, signal?: AbortSignal): Promise<Prepared>;
  appendEpoch(epoch: TaskRuntimeEpoch): Promise<void>;
  writeReceipt(receipt: GpuLifecycleReceipt): InvestigationContentRef;
  /** A failed transition is a fault of the owning lease it left uncertain (`cause` is the failure's code). */
  quarantineChanged(
    previous: GpuLifecyclePoint | null,
    failure: { cause: string; reason: string },
    force?: boolean,
  ): void;
}
