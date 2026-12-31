import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { samePath } from '../../platform/paths';
import {
  assertGpuContextLeaseOwnership,
  getDelegatedChildSessionId,
  getGpuContextLease,
  registerGpuFault,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import { gpuCliInvokerService } from '../../gpu-tool/GpuCliInvokerService';
import { gpuLifecycleReceipts, type GpuLifecyclePoint } from '../../gpu-tool/GpuLifecycleReceipts';
import { compareWithOwnedReplay } from '../../gpu-tool/GpuCaptureComparison';
import { reopenQuarantinedCapture, verifyOpenReplayPosition } from '../../gpu-tool/GpuCaptureRecovery';
import { ownsGpuInteractionLock } from '../../gpu-tool/GpuOperationCoordinator';
import { selectedCaptureDeviceId } from '../../gpu-tool/GpuCaptureLifecycle';
import { replayDeviceService } from '../../gpu-tool/captures/ReplayDeviceService';
import { gpuSessionService } from '../../gpu-tool/GpuSessionService';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { planArtifactWriter } from '../../sessions/run/sessionPlanArtifact';
import { approvedInvestigationContract } from '../../sessions/run/approvedInvestigationContract';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { verifyPlanInput } from '../../gpu-tool/prepareInvestigationPlan';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { TaskRegistry, createSessionTaskStore } from '../tasks';
import { listActiveDelegations } from './DirectTaskTurnLifecycle';
import { prepareGpuRuntimeEpoch } from './GpuRuntimeReprepare';
import { joinFaultedGpuChild } from './GpuRecoveryChildren';
import { inspectQuarantinedCapture, sessionRecoveryHost } from './ApprovedCaptureRecovery';
import type { SessionScope } from '@shared/types/session';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { InvestigationPlanContract } from '../../sessions/run/investigationPlanContract';
import type { ExecutionOffer } from '../../sessions/run/executionOffer';
import type { TurnHandle } from './TurnCoordinator';
import type { ApprovedCaptureHost } from './ApprovedCaptureHostContract';

type Destination = { inputId: string; contentSha256: string; deviceId: string };
type ApprovedExecution = { offer: ExecutionOffer; investigation: InvestigationPlanContract | null };

function assertCapturePlan(sessionId: string, projectId: string, { offer, investigation }: ApprovedExecution): void {
  if (
    offer.targetAgentId !== 'general' ||
    (investigation?.captureScope && investigation.captureScope.projectId !== projectId)
  )
    throw new AppError('GPU_CAPTURE_SCOPE_INVALID', 'the owning General session and project are required.');
  assertApprovedExecutionCurrent(sessionId, 'general', offer);
  const plan = planArtifactWriter.readMarkdown(sessionId, offer.plan.uri, offer.plan.hash);
  if (JSON.stringify(approvedInvestigationContract(offer, plan.investigation)) !== JSON.stringify(investigation))
    throw new AppError('APPROVED_PLAN_CHANGED', 'capture scope changed after preparation.');
}

/** Both inputs are re-resolved by content before the other one is opened beside the live replay. */
function comparisonAdapter(
  scope: SessionScope,
  resolve: (destination: Destination) => Promise<{ capture: { filePath: string } }>,
  assertPlan: () => void,
): ApprovedCaptureHost['compare'] {
  const identify = async (destination: Destination) => {
    const { capture } = await resolve(destination);
    const { inputId, contentSha256 } = destination;
    return { inputId, contentSha256, fileName: path.basename(capture.filePath), filePath: capture.filePath };
  };
  return async (live, other, args, binding, options) => {
    assertPlan();
    const { filePath: _live, ...left } = await identify(live);
    const { filePath, ...right } = await identify(other);
    const result = await compareWithOwnedReplay({ scope, binding, otherFilePath: filePath, args, ...options });
    return { result, inputs: { left, right } };
  };
}

/** Concrete main-process adapter; every destination is re-resolved from the owning project. */
export function createApprovedCaptureHost(input: {
  sessionId: string;
  projectId: string;
  approved?: ApprovedExecution | null;
  turn: TurnHandle;
}): ApprovedCaptureHost {
  const scope = { sessionId: input.sessionId, projectId: input.projectId };
  const approved = input.approved;
  const captureScope = approved?.investigation?.captureScope;
  const assertOwningTurn = () => {
    if (!input.turn.isLive(input.turn.generation) || !ownsGpuInteractionLock(input.sessionId, input.turn.turnId)) {
      throw new AppError('GPU_CAPTURE_OWNER_INVALID', 'the owning active turn lock is required.');
    }
  };
  const assertPlan = () => {
    assertOwningTurn();
    if (approved) assertCapturePlan(input.sessionId, input.projectId, approved);
  };
  const project = () => {
    if (sessionRecordStore.readSession(input.sessionId)?.projectId !== input.projectId)
      throw new AppError('GPU_CAPTURE_OWNER_INVALID');
    const value = projectWorkspaceStore.getProjectById(input.projectId);
    if (!value) throw new AppError('GPU_CAPTURE_PROJECT_MISSING');
    return value;
  };
  const resolve = async (destination: Destination) => {
    assertOwningTurn();
    const value = project();
    const capture = value.inputs.find((item) => item.inputId === destination.inputId);
    if (
      !capture ||
      capture.contentSha256 !== destination.contentSha256 ||
      (captureScope && destination.deviceId !== captureScope.deviceId) ||
      (await verifyPlanInput(value, capture)) !== destination.contentSha256
    )
      throw new AppError('GPU_APPROVED_CAPTURE_CHANGED', 'the registered input no longer matches its frozen bytes.');
    const state = gpuSessionService.snapshotReplayForSession(scope);
    if (selectedCaptureDeviceId(state) !== destination.deviceId) throw new AppError('GPU_APPROVED_DEVICE_CHANGED');
    const device = replayDeviceService.getDeviceById(destination.deviceId);
    if (!device || device.status !== 'online') throw new AppError('GPU_APPROVED_DEVICE_UNAVAILABLE');
    assertOwningTurn();
    return { capture, device };
  };
  return {
    assertPlan,
    ...sessionRecoveryHost(scope, input.turn.turnId),
    prepareReceipts: () => gpuLifecycleReceipts.prepare(),
    async quiescent(mode) {
      assertOwningTurn();
      if (
        getDelegatedChildSessionId(input.sessionId) ||
        (mode !== 'recovery' && (await listActiveDelegations(input.sessionId)).length)
      ) {
        throw new AppError('GPU_SWITCH_CHILD_ACTIVE', 'join delegated executions before changing capture.');
      }
      const open = await openExperiments(input.sessionId);
      // Recovery cannot wait for the model to close them: they are interrupted by the replay process itself.
      if (open.length && mode !== 'recovery')
        throw new AppError(
          'GPU_SWITCH_EXPERIMENT_OPEN',
          `close experiment ${open[0]!.experimentId} before changing capture.`,
        );
      return { openExperiments: open };
    },
    async snapshot(binding, signal) {
      const state = await gpuSessionService.currentAgentObservation(scope, binding.cli);
      assertOwningTurn();
      const lease = getGpuContextLease(input.sessionId);
      const opened = gpuSessionService.snapshotOpenedCaptureForSession(scope);
      if (!lease && !opened && !binding.identity && !state.inputId) return null;
      if (!binding.identity) {
        throw new AppError('GPU_SWITCH_STATE_UNVERIFIED', 'current replay projection is incomplete or inconsistent.');
      }
      const point = await verifyOpenReplayPosition({
        scope,
        state,
        binding,
        errorCode: 'GPU_SWITCH_STATE_UNVERIFIED',
        signal,
        strictProjection: true,
        assertCurrent: async (destination, openedFilePath) => {
          const resolved = await resolve(destination);
          if (!samePath(openedFilePath, resolved.capture.filePath)) {
            throw new AppError('GPU_SWITCH_STATE_UNVERIFIED', 'opened capture path differs from the registered input.');
          }
        },
      });
      assertOwningTurn();
      return point;
    },
    verifyDestination: async (destination) => void (await resolve(destination)),
    compare: comparisonAdapter(scope, resolve, assertPlan),
    async open(destination, binding, signal, onStopped) {
      const { capture, device } = await resolve(destination);
      assertPlan();
      const state = gpuSessionService.snapshotReplayForSession(scope);
      await gpuSessionService.openProjectInput(
        { ...scope, inputId: capture.inputId, filePath: capture.filePath, replayDevice: device },
        {
          binding,
          signal,
          expectedGeneration: state.generation,
          expectedCaptureSha256: destination.contentSha256,
          onDaemonStopped: (receipt) => onStopped(receipt.contextId),
        },
      );
    },
    async close(binding, signal, onStopped) {
      assertPlan();
      const state = gpuSessionService.snapshotReplayForSession(scope);
      if (
        !(await gpuSessionService.clearOpenedCaptureForSession(scope, {
          binding,
          signal,
          expectedGeneration: state.generation,
          onDaemonStopped: (receipt) => onStopped(receipt.contextId),
        }))
      )
        throw new AppError('GPU_RESTORE_CLOSE_UNCONFIRMED');
    },
    async restorePosition(point, binding, signal) {
      assertPlan();
      const state = gpuSessionService.snapshotReplayForSession(scope);
      await gpuSessionService.restoreAgentPosition(
        {
          ...scope,
          bindingGeneration: state.generation,
          eventId: point.native.eventId,
          target: point.target,
          isFinalOutput: point.isFinalOutput,
        },
        { binding, turnId: input.turn.turnId, signal },
      );
    },
    recoveryGuard(expectedRevision) {
      assertPlan();
      return () => {
        assertPlan();
        if (runtimePermissionStateService.getSnapshot().revision !== expectedRevision)
          throw new AppError('GPU_RECOVERY_PERMISSION_CHANGED');
      };
    },
    async joinRecoveryChild(signal) {
      await joinFaultedGpuChild(input.sessionId, input.turn, signal);
    },
    async inspectRecovery(point, binding, signal) {
      assertPlan();
      return inspectQuarantinedCapture({ ...scope, turnId: input.turn.turnId, point, binding, signal, resolve });
    },
    async reopenAfterFailure(destination, binding, signal, onStopped, guard, fault) {
      guard();
      await reopenQuarantinedCapture({
        ...scope,
        turnId: input.turn.turnId,
        destination,
        resolved: await resolve(destination),
        binding,
        signal,
        onStopped,
        guard,
        fault,
      });
    },
    async reprepare(previous, signal) {
      assertPlan();
      signal?.throwIfAborted();
      assertOwningTurn();
      const lease = getGpuContextLease(input.sessionId);
      if (lease && !assertGpuContextLeaseOwnership(scope)) throw new AppError('GPU_REPREPARE_OWNER_INVALID');
      const catalog = lease
        ? (await gpuCliInvokerService.loadCatalog(previous.binding.cli, true)).tools
        : previous.binding.definitions;
      signal?.throwIfAborted();
      const after = getGpuContextLease(input.sessionId);
      if (
        (lease?.version ?? null) !== (after?.version ?? null) ||
        (lease?.contextId ?? null) !== (after?.contextId ?? null)
      ) {
        throw new AppError('GPU_REPREPARE_OWNER_INVALID', 'lease changed during catalog verification.');
      }
      return prepareGpuRuntimeEpoch({
        ...scope,
        previousPlan: previous.plan,
        previousBinding: previous.binding,
        lease,
        catalog,
      });
    },
    async appendEpoch(epoch) {
      await new TaskRegistry(createSessionTaskStore(input.sessionId)).appendRuntimeEpochForTurn(
        input.turn.turnId,
        input.turn.generation,
        epoch,
      );
    },
    writeReceipt: (receipt) => gpuLifecycleReceipts.write(receipt),
    quarantineChanged(previous, failure, force) {
      const lease = getGpuContextLease(input.sessionId);
      if (
        lease &&
        (force ||
          !previous ||
          lease.contextId !== previous.native.contextId ||
          lease.version !== previous.native.leaseVersion)
      ) {
        registerTransitionFault(input.sessionId, lease.version, previous, failure.cause);
      }
    },
  };
}

/** Experiments the model left running or polluted on the current replay. */
async function openExperiments(
  sessionId: string,
): Promise<Array<{ experimentId: string; status: 'running' | 'polluted' }>> {
  const snapshot = await investigationArtifactService.snapshot(sessionId);
  return snapshot
    .list({ kind: 'experiment' })
    .filter((value) => value.status === 'ready' || value.status === 'draft')
    .map((entry) => snapshot.record(entry.artifactId).record as ExperimentRecord)
    .filter(
      (record): record is ExperimentRecord & { status: 'running' | 'polluted' } =>
        record.status === 'running' || record.status === 'polluted',
    )
    .map((record) => ({ experimentId: record.experimentId, status: record.status }));
}

/** A capture transition that did not finish verified leaves its owning lease uncertain. */
function registerTransitionFault(
  sessionId: string,
  expectedVersion: number,
  previous: GpuLifecyclePoint | null,
  cause: string,
): void {
  registerGpuFault({
    sessionId,
    expectedVersion,
    operation: 'capture_transition',
    nativeArgs: previous ? destinationOf(previous) : null,
    cause,
    reason: 'Capture transition did not finish with verified identity and receipts.',
  });
}

function destinationOf(point: GpuLifecyclePoint): Destination {
  return { inputId: point.inputId, contentSha256: point.contentSha256, deviceId: point.deviceId };
}
