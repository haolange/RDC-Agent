import { randomUUID } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { settingsService } from '../settings/settings-core/SettingsService';
import { projectWorkspaceStore, sessionRecordStore } from '../sessions/store/sessionStores';
import { probeProcess } from '../platform/process';
import { lifecycleLedger } from '../runtime/LifecycleLedger';
import { verifyPlanInput } from './prepareInvestigationPlan';
import { gpuSessionService } from './GpuSessionService';
import { replayDeviceService } from './captures/ReplayDeviceService';
import {
  acquireGpuPreparationLock,
  getGpuInteractionLock,
  ownsGpuInteractionLock,
  setGpuInteractionLock,
} from './GpuOperationCoordinator';
import { assertGpuContextLeaseOwnership, getGpuContextLease } from './GpuRuntimeContextRegistry';
import {
  listOwnedGpuDaemons,
  ownsGpuContextDaemon,
  gpuContextProcessesExited,
  releaseFaultedGpuContext,
  type GpuContextProcesses,
} from './OwnedGpuDaemonRegistry';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { freezeGpuTurnBinding } from './GpuTurnBindings';
import { readGpuSwitchSnapshot } from './GpuSwitchSnapshot';
import { readGpuContextStatus } from './GpuContextStatus';
import { classifyRecovery } from './GpuRecoveryClassification';
import { observedGpuProcessIdentity } from './GpuProcessIdentity';
import { gpuLifecycleReceipts, sameGpuLifecyclePosition, type GpuLifecyclePoint } from './GpuLifecycleReceipts';
import { withGpuHostRuntimeEnv } from './withGpuHostRuntimeEnv';
import type { SessionScope } from '@shared/types/session';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { ReplayDeviceEntry } from '@shared/types/device';
import type { GpuTurnBinding } from './GpuTurnBindings';
import type { CaptureRecoveryStatus, CaptureReplayState } from '@shared/types/captureReplay';
import type { GpuRecoveryClassification } from './GpuRecoveryClassification';
import type { ErrorCode } from '@shared/errors/errorCodes';

function authorize(scope: SessionScope): void {
  if (sessionRecordStore.readSession(scope.sessionId)?.projectId !== scope.projectId)
    throw new AppError('REPLAY_SCOPE_DENIED');
}

export function captureRecoveryStatus(scope: SessionScope): CaptureRecoveryStatus | null {
  authorize(scope);
  const fileNameOf = (inputId: string) =>
    projectWorkspaceStore.getProjectById(scope.projectId)?.inputs.find((value) => value.inputId === inputId)
      ?.fileName ?? inputId;
  const pending = gpuLifecycleReceipts.pending(scope.sessionId, scope.projectId);
  if (!pending) {
    const state = gpuSessionService.snapshotReplayForSession(scope);
    return sessionCaptureFaulted(scope) && state.inputId && state.replayDeviceId
      ? {
          kind: 'rebuild',
          input: { inputId: state.inputId, fileName: fileNameOf(state.inputId), deviceId: state.replayDeviceId },
        }
      : null;
  }
  const original = pending.baseline.original;
  return {
    kind: 'restore',
    pendingCount: pending.count,
    original: original
      ? {
          inputId: original.inputId,
          fileName: fileNameOf(original.inputId),
          deviceId: original.deviceId,
          eventId: original.native.eventId,
        }
      : null,
  };
}

/**
 * Who recovers a session's replay: a person from Capture, who is offered the earliest unresolved entry, or the owning
 * turn before its model starts, which names the entry it answers for, or null to rebuild the replay that is open.
 */
export type CaptureRecoveryAuthority =
  | { kind: 'user'; bindingGeneration: number }
  | { kind: 'turn'; turnId: string; baseline: InvestigationContentRef | null };

/** The replay needs a rebuild: its lease is quarantined, or an opened capture failed into the error phase. */
export function sessionCaptureFaulted(scope: SessionScope): boolean {
  return (
    Boolean(getGpuContextLease(scope.sessionId)?.quarantineReason) ||
    (gpuSessionService.snapshotReplayForSession(scope).phase === 'error' &&
      gpuSessionService.snapshotOpenedCaptureForSession(scope) !== null)
  );
}

/**
 * Brings a session's replay back to a known, usable position. An unresolved signed baseline, whichever plan signed
 * it, is restored and resolved; otherwise a faulted replay is rebuilt on the same input and device. A person runs
 * this from Capture under its own lock; the owning turn runs it under the turn's lock before its model starts.
 */
export async function recoverSessionCapture(
  scope: SessionScope,
  authority: CaptureRecoveryAuthority,
): Promise<CaptureReplayState> {
  authorize(scope);
  const findPending = () =>
    gpuLifecycleReceipts.pending(
      scope.sessionId,
      scope.projectId,
      (_baseline, ref) => authority.kind === 'user' || ref.uri === authority.baseline?.uri,
    );
  const pending = findPending();
  if (!pending && !sessionCaptureFaulted(scope)) throw new AppError('GPU_RECOVERY_NOT_REQUIRED');
  const owner = authority.kind === 'turn' ? authority.turnId : `capture-restore-${randomUUID()}`;
  if (authority.kind === 'user') {
    if (gpuSessionService.snapshotReplayForSession(scope).generation !== authority.bindingGeneration)
      throw new AppError('GPU_BINDING_CHANGED', 'refresh the current capture state.');
    if (getGpuInteractionLock(scope.sessionId))
      throw new AppError('GPU_INTERACTION_LOCKED', 'stop the owning execution first.');
    acquireGpuPreparationLock(scope.sessionId, owner);
  }
  try {
    const guard = () => {
      authorize(scope);
      if (!ownsGpuInteractionLock(scope.sessionId, owner)) throw new AppError('GPU_RECOVERY_OWNER_INVALID');
      if (JSON.stringify(findPending()?.ref ?? null) !== JSON.stringify(pending?.ref ?? null))
        throw new AppError('GPU_RECOVERY_RECORD_CHANGED');
    };
    guard();
    if (pending) await restorePendingBaseline(scope, pending, owner, guard);
    else await rebuildFaultedCapture(scope, owner, guard);
  } finally {
    if (authority.kind === 'user') setGpuInteractionLock(scope.sessionId, owner, false);
  }
  return gpuSessionService.snapshotReplayForSession(scope);
}

type PendingBaseline = NonNullable<ReturnType<typeof gpuLifecycleReceipts.pending>>;
type Destination = { inputId: string; contentSha256: string; deviceId: string };

/** The registered input still has the recorded bytes and its device is online and not held by another session. */
async function recoveryTarget(
  scope: SessionScope,
  destination: Destination,
): Promise<{ capture: { inputId: string; filePath: string }; device: ReplayDeviceEntry }> {
  const project = projectWorkspaceStore.getProjectById(scope.projectId);
  if (!project) throw new AppError('GPU_CAPTURE_PROJECT_MISSING');
  const capture = project.inputs.find((value) => value.inputId === destination.inputId);
  if (
    !capture ||
    capture.contentSha256 !== destination.contentSha256 ||
    (await verifyPlanInput(project, capture)) !== destination.contentSha256
  )
    throw new AppError('GPU_RECOVERY_INPUT_CHANGED');
  const device = replayDeviceService.getDeviceById(destination.deviceId);
  if (!device || device.status !== 'online') throw new AppError('GPU_APPROVED_DEVICE_UNAVAILABLE');
  const deviceOwner = gpuSessionService.getDeviceOwner(device.id);
  if (deviceOwner && (deviceOwner.projectId !== scope.projectId || deviceOwner.sessionId !== scope.sessionId))
    throw new AppError('GPU_DEVICE_IN_USE');
  return { capture, device };
}

/** Restore the signed original position of an unresolved baseline and close its chain with a `resolved` receipt. */
async function restorePendingBaseline(
  scope: SessionScope,
  initial: PendingBaseline,
  owner: string,
  guard: () => void,
): Promise<void> {
  assertPriorProcessesReleased(initial, gpuSessionService.snapshotReplayForSession(scope).contextId);
  const original = initial.baseline.original;
  const target = original ? await recoveryTarget(scope, original) : null;
  guard();
  const priorBinding = gpuSessionService.recoveryBinding(scope);
  const cli =
    priorBinding?.cli ?? withGpuHostRuntimeEnv(structuredClone(settingsService.snapshot().user.tooling.gpuCli));
  const catalog = original ? (await gpuCliInvokerService.loadCatalog(cli, true)).tools : [];
  const exitedProcesses = await admitQuarantinedContext(scope, cli, initial.identities);
  guard();
  let current = await observedPosition(scope);
  if (
    current &&
    current.native.replacementCount &&
    (!original ||
      current.inputId !== original.inputId ||
      current.contentSha256 !== original.contentSha256 ||
      current.deviceId !== original.deviceId ||
      current.native.replacementFingerprint !== original.native.replacementFingerprint)
  ) {
    throw new AppError(
      'GPU_RECOVERY_REPLACEMENTS_ACTIVE',
      'restore the current replacements before changing the replay.',
    );
  }
  const sameInput =
    current &&
    original &&
    current.inputId === original.inputId &&
    current.contentSha256 === original.contentSha256 &&
    current.deviceId === original.deviceId &&
    current.native.replacementFingerprint === original.native.replacementFingerprint;
  if (original?.native.replacementCount && !sameInput) throw new AppError('GPU_ORIGINAL_REPLACEMENTS_UNRESTORABLE');
  if (!sameInput && gpuSessionService.snapshotReplayForSession(scope).contextId) {
    if (!priorBinding) throw new AppError('GPU_RECOVERY_OWNER_INVALID');
    await closeFaultedReplay(scope, priorBinding, exitedProcesses);
    guard();
    current = null;
  }
  if (original && target && !sameInput) {
    await reopenInput(scope, { destination: original, ...target, cli, catalog, owner, guard });
    current = await observedPosition(scope);
  }
  if (original && !sameGpuLifecyclePosition(current, original)) {
    const binding = gpuSessionService.recoveryBinding(scope);
    const latest = gpuSessionService.snapshotReplayForSession(scope);
    if (!binding) throw new AppError('GPU_RECOVERY_OWNER_INVALID');
    await gpuSessionService.restoreAgentPosition(
      {
        ...scope,
        bindingGeneration: latest.generation,
        eventId: original.native.eventId,
        target: original.target,
        isFinalOutput: original.isFinalOutput,
      },
      { binding, turnId: owner },
    );
    guard();
    current = await observedPosition(scope);
  }
  if (!sameGpuLifecyclePosition(current, original)) throw new AppError('GPU_RESTORE_UNCONFIRMED');
  const { event: _event, original: _original, ...base } = initial.baseline;
  gpuLifecycleReceipts.write({
    ...base,
    event: 'resolved',
    operationId: randomUUID(),
    recordedAt: Date.now(),
    baseline: initial.ref,
    observed: current,
  });
}

/** Rebuild a faulted replay with no signed baseline to return to: same input, same device, a fresh context. */
async function rebuildFaultedCapture(scope: SessionScope, owner: string, guard: () => void): Promise<void> {
  const state = gpuSessionService.snapshotReplayForSession(scope);
  if (!state.inputId || !state.captureHash || !state.replayDeviceId)
    throw new AppError('GPU_RECOVERY_IDENTITY_UNVERIFIED', 'the faulted replay names no input or device.');
  const destination = { inputId: state.inputId, contentSha256: state.captureHash, deviceId: state.replayDeviceId };
  const target = await recoveryTarget(scope, destination);
  guard();
  const priorBinding = gpuSessionService.recoveryBinding(scope);
  if (!priorBinding) throw new AppError('GPU_RECOVERY_OWNER_INVALID');
  const catalog = (await gpuCliInvokerService.loadCatalog(priorBinding.cli, true)).tools;
  const exitedProcesses = await admitQuarantinedContext(scope, priorBinding.cli, []);
  guard();
  await closeFaultedReplay(scope, priorBinding, exitedProcesses);
  guard();
  await reopenInput(scope, { destination, ...target, cli: priorBinding.cli, catalog, owner, guard });
}

async function closeFaultedReplay(
  scope: SessionScope,
  binding: GpuTurnBinding,
  exitedProcesses: GpuContextProcesses | undefined,
  signal?: AbortSignal,
  onDaemonStopped?: (contextId: string) => void,
): Promise<void> {
  const latest = gpuSessionService.snapshotReplayForSession(scope);
  if (
    !(await gpuSessionService.clearOpenedCaptureForSession(scope, {
      binding,
      signal,
      expectedGeneration: latest.generation,
      ...(onDaemonStopped ? { onDaemonStopped: (receipt) => onDaemonStopped(receipt.contextId) } : {}),
      exitedProcesses,
    }))
  )
    throw new AppError('GPU_RECOVERY_CLOSE_UNCONFIRMED');
}

/** Clear the quarantined context, confirm its daemon stopped, then prepare the same device and reopen the same input. */
export async function reopenQuarantinedCapture(input: {
  sessionId: string;
  projectId: string;
  turnId: string;
  destination: Destination;
  resolved: { capture: { inputId: string; filePath: string }; device: ReplayDeviceEntry };
  binding: GpuTurnBinding;
  signal: AbortSignal | undefined;
  onStopped: (contextId: string) => void;
  guard: () => void;
  /** The classified failure: a silent daemon is stopped, and an exited one is closed without native calls. */
  fault: { classification: GpuRecoveryClassification; processes: GpuContextProcesses };
}): Promise<void> {
  const scope = { sessionId: input.sessionId, projectId: input.projectId };
  const faulted = getGpuContextLease(input.sessionId)?.contextId;
  if (!faulted) throw new AppError('GPU_RECOVERY_IDENTITY_UNVERIFIED', 'the faulted lease is gone.');
  const exitedProcesses = releaseFaultedGpuContext(faulted, input.fault.classification, input.fault.processes);
  await closeFaultedReplay(scope, input.binding, exitedProcesses, input.signal, (contextId) =>
    input.onStopped(contextId),
  );
  input.guard();
  input.signal?.throwIfAborted();
  await reopenInput(scope, {
    destination: input.destination,
    ...input.resolved,
    binding: input.binding,
    owner: input.turnId,
    guard: input.guard,
    signal: input.signal,
  });
}

/** Reopen the input on its device under an explicit or fresh binding; the caller observes the reopened position. */
async function reopenInput(
  scope: SessionScope,
  input: {
    destination: Destination;
    capture: { inputId: string; filePath: string };
    device: ReplayDeviceEntry;
    owner: string;
    guard: () => void;
    binding?: GpuTurnBinding;
    cli?: GpuCliInvokerSettings;
    catalog?: readonly Record<string, unknown>[];
    signal?: AbortSignal;
  },
): Promise<void> {
  const { destination, capture, device, guard, signal } = input;
  const closed = gpuSessionService.snapshotReplayForSession(scope);
  const activeBinding = input.binding ?? freezeGpuTurnBinding(input.cli!, input.catalog!, null);
  const prepared = await gpuSessionService.prepareAgentDevice(
    {
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      deviceId: device.id,
      bindingGeneration: closed.generation,
    },
    { binding: activeBinding, turnId: input.owner, ...(signal ? { signal } : {}), assertAuthorized: guard },
  );
  if (!prepared.success)
    throw new AppError(
      'GPU_RECOVERY_DEVICE_UNAVAILABLE',
      prepared.error?.code ?? 'device preparation did not complete',
    );
  guard();
  signal?.throwIfAborted();
  const liveDevice = replayDeviceService.getDeviceById(device.id);
  if (
    !liveDevice ||
    liveDevice.status !== 'online' ||
    liveDevice.type !== device.type ||
    liveDevice.serial !== device.serial
  )
    throw new AppError('GPU_APPROVED_DEVICE_CHANGED');
  await gpuSessionService.openProjectInput(
    {
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      inputId: capture.inputId,
      filePath: capture.filePath,
      replayDevice: liveDevice,
    },
    {
      binding: activeBinding,
      ...(signal ? { signal } : {}),
      expectedGeneration: prepared.state.generation,
      expectedCaptureSha256: destination.contentSha256,
    },
  );
  guard();
}

/**
 * A quarantined current context is closed only after the shared recovery admission explains its processes against
 * the last identity main verified for it. A person starts this restore, so it is not counted against an attempt budget.
 * Returns the processes a daemon-side rebuild left gone, which the close then confirms instead of stopping them.
 */
async function admitQuarantinedContext(
  scope: SessionScope,
  cli: GpuCliInvokerSettings,
  recorded: PendingBaseline['identities'],
): Promise<GpuContextProcesses | undefined> {
  const lease = getGpuContextLease(scope.sessionId);
  if (!lease?.quarantineReason) return undefined;
  const verified =
    observedGpuProcessIdentity(lease.contextId) ??
    recorded.filter((value) => value.contextId === lease.contextId).at(-1)?.processIdentity;
  const replaySessionId = lease.runtimeContext.replaySessionId;
  if (!verified || !replaySessionId)
    throw new AppError('GPU_RECOVERY_PROCESS_UNEXPLAINED', 'no verified process identity for the quarantined context.');
  const status = await readGpuContextStatus({ contextId: lease.contextId, settings: cli });
  const classification = classifyRecovery({
    verified,
    replaySessionId,
    status,
    faultCode: lease.quarantineCause?.code,
    verifiedCaptureFileId: lease.runtimeContext.captureFileId,
    deviceActionPending: !!gpuSessionService.snapshotReplayForSession(scope).preparation.issue?.deviceAction,
    budget: null,
    processesExited: gpuContextProcessesExited(verified),
    ownsDaemon: ownsGpuContextDaemon(lease.contextId),
  });
  lifecycleLedger.record({
    kind: 'recovery_step',
    sessionId: scope.sessionId,
    step: 'user-restore-classified',
    decision: classification.decision,
    reason: classification.reason,
    ...(classification.decision === 'quarantined' ? { errorCode: classification.code } : {}),
  });
  if (classification.decision === 'quarantined') throw new AppError(classification.code, classification.reason);
  return releaseFaultedGpuContext(lease.contextId, classification, verified);
}

export async function verifyOpenReplayPosition(input: {
  scope: SessionScope;
  state: CaptureReplayState;
  binding: GpuTurnBinding | null | undefined;
  errorCode: ErrorCode;
  signal?: AbortSignal;
  strictProjection?: boolean;
  assertCurrent?: (destination: Destination, openedFilePath: string) => Promise<void>;
}): Promise<GpuLifecyclePoint> {
  const { scope, state, binding, errorCode, signal, strictProjection } = input;
  const owner = assertGpuContextLeaseOwnership(scope);
  const lease = getGpuContextLease(scope.sessionId);
  const opened = gpuSessionService.snapshotOpenedCaptureForSession(scope);
  if (
    lease?.quarantineReason ||
    !owner ||
    !opened ||
    !binding ||
    state.phase !== 'ready' ||
    !state.inputId ||
    !state.captureHash ||
    !state.replayDeviceId ||
    !state.observation ||
    (!strictProjection && state.contextId !== owner.contextId) ||
    opened.contextId !== owner.contextId ||
    opened.inputId !== state.inputId ||
    (strictProjection &&
      (opened.status !== 'open' ||
        opened.deviceId !== state.replayDeviceId ||
        owner.runtimeContext.deviceId !== state.replayDeviceId ||
        opened.captureFileId !== owner.runtimeContext.captureFileId ||
        opened.replaySessionId !== owner.runtimeContext.replaySessionId))
  ) {
    throw new AppError(errorCode, 'current replay projection is incomplete or inconsistent.');
  }
  const destination: Destination = {
    inputId: state.inputId,
    contentSha256: state.captureHash,
    deviceId: state.replayDeviceId,
  };
  await input.assertCurrent?.(destination, opened.filePath);
  const native = await readGpuSwitchSnapshot({ ...scope, binding, signal });
  if (native.eventId !== state.appliedEventId) {
    throw new AppError(errorCode, 'native and displayed event positions differ.');
  }
  return {
    ...destination,
    native,
    target: state.target,
    isFinalOutput: state.isFinalOutput,
  };
}

async function observedPosition(scope: SessionScope): Promise<GpuLifecyclePoint | null> {
  const state = gpuSessionService.snapshotReplayForSession(scope);
  const lease = getGpuContextLease(scope.sessionId);
  if (!state.contextId && !lease && !gpuSessionService.snapshotOpenedCaptureForSession(scope)) return null;
  // A quarantined context can be closed by this explicit user action, but cannot be claimed as an observed position.
  if (lease?.quarantineReason || state.phase === 'error') return null;
  return verifyOpenReplayPosition({
    scope,
    state,
    binding: gpuSessionService.recoveryBinding(scope),
    errorCode: 'GPU_RECOVERY_IDENTITY_UNVERIFIED',
  });
}

function assertPriorProcessesReleased(
  pending: NonNullable<ReturnType<typeof gpuLifecycleReceipts.pending>>,
  currentContext: string | null,
): void {
  if (listOwnedGpuDaemons().some((record) => record.ownerPid !== process.pid))
    throw new AppError('GPU_RECOVERY_OLD_OWNER_UNCONFIRMED');
  for (const identity of pending.identities) {
    if (identity.stopped || identity.contextId === currentContext) continue;
    // pid + birth: a reused pid is a different process, and an unreadable identity is never proof of exit.
    for (const birth of [identity.processIdentity.daemon, identity.processIdentity.worker]) {
      if (probeProcess({ pid: birth.pid, birth: birth.start_generation }) === 'exited') continue;
      throw new AppError('GPU_RECOVERY_OLD_PROCESS_UNCONFIRMED', 'an earlier daemon or worker may still be alive.');
    }
  }
}
