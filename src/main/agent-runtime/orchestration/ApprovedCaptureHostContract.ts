import type { RdcLifecyclePoint, RdcLifecycleReceipt, RdcLifecycleReceipts } from '../../rdc/RdcLifecycleReceipts';
import type { RdcTurnBinding } from '../../rdc/RdcTurnBindings';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { TaskRuntimeEpoch } from '../tasks/taskExecutionSchemas';
import type { RdcRecoveryObservation } from '../../rdc/RdcContextStatus';
import type { RdcRecoveryClassification } from '../../rdc/RdcRecoveryClassification';
import type { RdcProcessIdentity } from '../../rdc/RdcProcessIdentity';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

type Destination = { inputId: string; contentSha256: string; deviceId: string };
export type Prepared = { plan: EffectiveRuntimePlan; binding: RdcTurnBinding };
export type RecoveryFacts = {
  cause: { operation: string; argsFingerprint: string; code: string };
  observed: RdcRecoveryObservation;
  classification: RdcRecoveryClassification;
  /** Signed recovery attempts already made on this input, content and device. */
  attempts: number;
};
/** What the approved capture controller asks of the main process: every capture fact and change goes through it. */
export interface ApprovedCaptureHost {
  assertPlan(): void;
  /** The earliest unresolved signed baseline of this session and project, if any; `lease` keeps to that replay's. */
  pendingRecord(lease?: { contextId: string; leaseVersion: number }): ReturnType<RdcLifecycleReceipts['pending']>;
  /** The owning lease when it is quarantined: only recovery may act on it. */
  quarantinedContext(): { contextId: string; leaseVersion: number } | null;
  /** The session's replay is quarantined or failed into the error phase. */
  sessionFaulted(): boolean;
  /** Under this turn's lock: restores that unresolved baseline, or rebuilds the open faulted replay when it is null. */
  recoverSession(baseline: InvestigationContentRef | null): Promise<void>;
  /** The owning lease is still the replay `binding` froze: its context, version, capture and replay session. */
  bindingCurrent(binding: RdcTurnBinding): boolean;
  prepareReceipts(): void;
  /** Throws while children or experiments are open; in recovery mode it returns the open experiments instead. */
  quiescent(
    mode?: 'recovery',
  ): Promise<{ openExperiments: Array<{ experimentId: string; status: 'running' | 'polluted' }> }>;
  snapshot(binding: RdcTurnBinding, signal?: AbortSignal): Promise<RdcLifecyclePoint | null>;
  verifyDestination(destination: Destination): Promise<void>;
  open(
    destination: Destination,
    binding: RdcTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
  ): Promise<void>;
  close(
    binding: RdcTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
  ): Promise<void>;
  restorePosition(point: RdcLifecyclePoint, binding: RdcTurnBinding, signal?: AbortSignal): Promise<void>;
  recoveryGuard(expectedRevision: number): () => void;
  joinRecoveryChild(signal?: AbortSignal): Promise<void>;
  inspectRecovery(point: RdcLifecyclePoint, binding: RdcTurnBinding, signal?: AbortSignal): Promise<RecoveryFacts>;
  /** `fault` is the classified process failure, so a silent daemon is stopped or an exited one closed without it. */
  reopenAfterFailure(
    destination: Destination,
    binding: RdcTurnBinding,
    signal: AbortSignal | undefined,
    onStopped: (contextId: string) => void,
    guard: () => void,
    fault: { classification: RdcRecoveryClassification; processes: RdcProcessIdentity },
  ): Promise<void>;
  reprepare(previous: Prepared, signal?: AbortSignal): Promise<Prepared>;
  appendEpoch(epoch: TaskRuntimeEpoch): Promise<void>;
  writeReceipt(receipt: RdcLifecycleReceipt): InvestigationContentRef;
  /** A failed transition is a fault of the owning lease it left uncertain (`cause` is the failure's code). */
  quarantineChanged(
    previous: RdcLifecyclePoint | null,
    failure: { cause: string; reason: string },
    force?: boolean,
  ): void;
}
