import { AppError } from '@shared/errors/appError';
import { samePath } from '../../platform/paths';
import {
  getDelegatedChildSessionId,
  getRdcContextLease,
  quarantinedRdcContextLease,
} from '../../rdc/RdcRuntimeContextRegistry';
import { recoverSessionCapture, sessionCaptureFaulted } from '../../rdc/RdcCaptureRecovery';
import { rdcSessionService } from '../../rdc/RdcSessionService';
import { readRdcContextStatus, rdcRecoveryObservation } from '../../rdc/RdcContextStatus';
import { classifyRecovery, RDC_RECOVERY_ATTEMPT_LIMIT } from '../../rdc/RdcRecoveryClassification';
import { rdcLifecycleReceipts } from '../../rdc/RdcLifecycleReceipts';
import { ownsRdcContextDaemon, rdcContextProcessesExited } from '../../rdc/OwnedRdcDaemonRegistry';
import type { RdcLifecyclePoint } from '../../rdc/RdcLifecycleReceipts';
import type { RdcTurnBinding } from '../../rdc/RdcTurnBindings';
import type { RecoveryFacts } from './ApprovedCaptureHostContract';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';

type Destination = { inputId: string; contentSha256: string; deviceId: string };

/** The session-level recovery members of the capture host: the unresolved entry, the fault, the host's recovery. */
export function sessionRecoveryHost(scope: { sessionId: string; projectId: string }, turnId: string) {
  return {
    pendingRecord(lease?: { contextId: string; leaseVersion: number }) {
      return rdcLifecycleReceipts.pending(
        scope.sessionId,
        scope.projectId,
        ({ original }) =>
          !lease ||
          (original?.native.contextId === lease.contextId && original.native.leaseVersion === lease.leaseVersion),
      );
    },
    quarantinedContext() {
      const lease = quarantinedRdcContextLease(scope);
      return lease ? { contextId: lease.contextId, leaseVersion: lease.version } : null;
    },
    sessionFaulted: () => sessionCaptureFaulted(scope),
    async recoverSession(baseline: InvestigationContentRef | null) {
      await recoverSessionCapture(scope, { kind: 'turn', turnId, baseline });
    },
    bindingCurrent(binding: RdcTurnBinding) {
      const lease = getRdcContextLease(scope.sessionId);
      const identity = binding.identity;
      if (!lease || !identity) return !lease && !identity;
      return (
        identity.contextId === lease.contextId &&
        identity.version === lease.version &&
        identity.runtimeContext?.captureFileId === lease.runtimeContext.captureFileId &&
        identity.runtimeContext?.replaySessionId === lease.runtimeContext.replaySessionId
      );
    },
  };
}

/**
 * What recovery may act on: the quarantined owning lease, still the one `point` verified, its projection, the frozen
 * input and the read-only context status, classified by the shared `classifyRecovery` admission. Nothing here starts a
 * worker or changes the replay; the caller signs the decision into its intent before acting on it.
 */
export async function inspectQuarantinedCapture(input: {
  sessionId: string;
  projectId: string;
  turnId: string;
  point: RdcLifecyclePoint;
  binding: RdcTurnBinding;
  signal?: AbortSignal;
  resolve: (destination: Destination) => Promise<{ capture: { filePath: string } }>;
}): Promise<RecoveryFacts> {
  const { point, binding } = input;
  const scope = { sessionId: input.sessionId, projectId: input.projectId };
  const lease = getRdcContextLease(input.sessionId);
  const state = rdcSessionService.snapshotReplayForSession(scope);
  const opened = rdcSessionService.snapshotOpenedCaptureForSession(scope);
  const identity = binding.identity;
  if (
    !lease?.quarantineReason ||
    !lease.quarantineCause ||
    lease.delegatedFrom ||
    getDelegatedChildSessionId(input.sessionId) ||
    lease.ownerSessionId !== input.sessionId ||
    lease.ownerProjectId !== input.projectId ||
    lease.contextId !== point.native.contextId ||
    lease.version !== point.native.leaseVersion ||
    lease.runtimeContext.replaySessionId !== point.native.replaySessionId ||
    lease.runtimeContext.captureFileId !== point.native.captureFileId ||
    identity?.contextId !== lease.contextId ||
    identity.version !== lease.version ||
    identity.ownerSessionId !== input.sessionId ||
    state.inputId !== point.inputId ||
    state.captureHash !== point.contentSha256 ||
    state.replayDeviceId !== point.deviceId ||
    !opened ||
    opened.inputId !== point.inputId ||
    opened.contextId !== lease.contextId
  ) {
    throw new AppError(
      'RDC_RECOVERY_IDENTITY_UNVERIFIED',
      'the current failure does not match the last verified capture.',
    );
  }
  const destination = { inputId: point.inputId, contentSha256: point.contentSha256, deviceId: point.deviceId };
  const resolved = await input.resolve(destination);
  if (!samePath(opened.filePath, resolved.capture.filePath))
    throw new AppError('RDC_RECOVERY_IDENTITY_UNVERIFIED', 'input path changed.');
  const status = await readRdcContextStatus({
    contextId: lease.contextId,
    settings: binding.cli,
    signal: input.signal,
  });
  const after = getRdcContextLease(input.sessionId);
  if (
    after?.version !== lease.version ||
    after.contextId !== lease.contextId ||
    JSON.stringify(after.quarantineCause) !== JSON.stringify(lease.quarantineCause)
  )
    throw new AppError('RDC_RECOVERY_IDENTITY_UNVERIFIED', 'the quarantined binding changed during observation.');
  const observed = rdcRecoveryObservation(status, point.native.replaySessionId);
  const { attempts } = rdcLifecycleReceipts.recoveryAttempts(
    input.sessionId,
    input.projectId,
    destination,
    input.turnId,
  );
  const classification = classifyRecovery({
    verified: point.native.processIdentity,
    replaySessionId: point.native.replaySessionId,
    status,
    faultCode: lease.quarantineCause.code,
    verifiedCaptureFileId: point.native.captureFileId,
    deviceActionPending: !!state.preparation.issue?.deviceAction,
    budget: { attempts, limit: RDC_RECOVERY_ATTEMPT_LIMIT },
    processesExited: rdcContextProcessesExited(point.native.processIdentity),
    ownsDaemon: ownsRdcContextDaemon(lease.contextId),
  });
  return { cause: lease.quarantineCause, observed, classification, attempts };
}
