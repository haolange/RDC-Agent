import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearGpuContextLeases,
  registerGpuFault,
  setGpuRuntimeContextForSession,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import { freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { setGpuInteractionLock } from '../../gpu-tool/GpuOperationCoordinator';
import { liveContextStatus, stuckContextStatus } from '../../testing/gpuContextStatusFixture';
import { CONTRACT_OBLIGATIONS } from '../../testing/investigationTestFixtures';
import { createApprovedCaptureHost } from './ApprovedCaptureHost';
import { TurnHandle } from './TurnCoordinator';
import type { InvestigationPlanContract } from '../../sessions/run/investigationPlanContract';
import type { ExecutionOffer } from '../../sessions/run/executionOffer';

const mock = vi.hoisted(() => ({
  state: vi.fn(),
  opened: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  restore: vi.fn(),
  prepareDevice: vi.fn(),
  project: vi.fn(),
  session: vi.fn(),
  verifyInput: vi.fn(),
  device: vi.fn(),
  snapshot: vi.fn(),
  status: vi.fn(),
  attempts: vi.fn(),
  permission: vi.fn(),
  active: vi.fn(),
  entries: vi.fn(),
  readRecord: vi.fn(),
  assertOffer: vi.fn(),
  readPlan: vi.fn(),
  parsePlan: vi.fn(),
}));
vi.mock('../../gpu-tool/GpuSessionService', () => ({
  gpuSessionService: {
    snapshotReplayForSession: mock.state,
    currentAgentObservation: async (scope: unknown) => mock.state(scope),
    snapshotOpenedCaptureForSession: mock.opened,
    openProjectInput: mock.open,
    clearOpenedCaptureForSession: mock.close,
    restoreAgentPosition: mock.restore,
    prepareAgentDevice: mock.prepareDevice,
  },
}));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession: mock.session },
  projectWorkspaceStore: { getProjectById: mock.project },
}));
vi.mock('../../gpu-tool/prepareInvestigationPlan', () => ({ verifyPlanInput: mock.verifyInput }));
vi.mock('../../sessions/run/handoffSkills', () => ({ assertApprovedExecutionCurrent: mock.assertOffer }));
vi.mock('../../sessions/run/sessionPlanArtifact', () => ({ planArtifactWriter: { readMarkdown: mock.readPlan } }));
vi.mock('../../sessions/run/approvedInvestigationContract', () => ({ approvedInvestigationContract: mock.parsePlan }));
vi.mock('../../gpu-tool/GpuSwitchSnapshot', () => ({ readGpuSwitchSnapshot: mock.snapshot }));
vi.mock('../../gpu-tool/GpuContextStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../gpu-tool/GpuContextStatus')>()),
  readGpuContextStatus: mock.status,
}));
vi.mock('../../runtime/RuntimePermissionStateService', () => ({
  runtimePermissionStateService: { getSnapshot: mock.permission },
}));
vi.mock('../../gpu-tool/captures/ReplayDeviceService', () => ({ replayDeviceService: { getDeviceById: mock.device } }));
vi.mock('../../gpu-tool/GpuLifecycleReceipts', () => ({
  gpuLifecycleReceipts: { prepare: vi.fn(), write: vi.fn(), pending: vi.fn(), recoveryAttempts: mock.attempts },
}));
vi.mock('../../investigation/InvestigationArtifactService', () => ({
  investigationArtifactService: { snapshot: async () => ({ list: mock.entries, record: mock.readRecord }) },
}));
vi.mock('./DirectTaskTurnLifecycle', () => ({ listActiveDelegations: mock.active }));

const offer: ExecutionOffer = {
  offerId: '5f0c1f8e-3a2b-4c6d-9e7f-0a1b2c3d4e5f',
  sourceAgentId: 'analyzer',
  targetAgentId: 'general',
  plan: { uri: 'session://plans/p.md', hash: 'c'.repeat(64) },
  requiredSkillIds: [],
  label: 'Continue',
  prompt: 'Execute',
  approvedAt: 1,
};
const contract: InvestigationPlanContract = {
  ...CONTRACT_OBLIGATIONS,
  mission: 'analyzer',
  captureScope: {
    projectId: 'p',
    deviceId: 'local',
    comparisonGoal: 'compare',
    inputs: [{ inputId: 'a', fileName: 'a.rdc', contentSha256: 'a'.repeat(64) }],
  },
};
const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};
const destination = { inputId: 'a', contentSha256: 'a'.repeat(64), deviceId: 'local' };
const processIdentity = {
  status: 'available' as const,
  daemon: { pid: 10, start_generation: 'windows-filetime:1' },
  worker: { pid: 11, start_generation: 'windows-filetime:2' },
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.session.mockReturnValue({ projectId: 'p' });
  mock.project.mockReturnValue({
    projectId: 'p',
    rootPath: '/project',
    inputs: [{ inputId: 'a', filePath: '/project/a.rdc', contentSha256: 'a'.repeat(64) }],
  });
  mock.verifyInput.mockResolvedValue('a'.repeat(64));
  mock.device.mockReturnValue({ id: 'local', type: 'local', status: 'online' });
  mock.state.mockReturnValue({
    phase: 'ready',
    generation: 3,
    inputId: 'a',
    captureHash: 'a'.repeat(64),
    replayDeviceId: 'local',
    preparation: { targetDeviceId: 'local', phase: 'ready' },
    appliedEventId: 5,
    observation: {},
    target: null,
    isFinalOutput: false,
  });
  mock.opened.mockReturnValue({
    status: 'open',
    inputId: 'a',
    filePath: '/project/a.rdc',
    deviceId: 'local',
    contextId: 'ctx',
    captureFileId: 'file',
    replaySessionId: 'replay',
  });
  mock.snapshot.mockResolvedValue({
    contextId: 'ctx',
    leaseVersion: 1,
    replaySessionId: 'replay',
    captureFileId: 'file',
    eventId: 5,
    replacementCount: 0,
    replacementFingerprint: '0'.repeat(64),
    processIdentity,
  });
  mock.status.mockResolvedValue(liveContextStatus());
  mock.attempts.mockReturnValue({ attempts: 0, failed: 0 });
  mock.permission.mockReturnValue({ revision: 1, mode: 'full-access' });
  mock.active.mockResolvedValue([]);
  mock.entries.mockReturnValue([]);
  mock.readPlan.mockReturnValue({ investigation: contract });
  mock.parsePlan.mockReturnValue(contract);
  mock.open.mockResolvedValue(undefined);
  mock.close.mockResolvedValue(true);
  mock.prepareDevice.mockResolvedValue({ success: true, state: { generation: 5 } });
});

it('checks quarantined process identity and reconnects the same device under unchanged authority', async () => {
  const { host, binding } = fixture();
  registerGpuFault({
    sessionId: 's',
    expectedVersion: binding.identity!.version,
    operation: 'test.run',
    nativeArgs: {},
    cause: 'native_failure',
    reason: 'fault',
  });
  const point = {
    ...destination,
    target: null,
    isFinalOutput: false,
    native: {
      contextId: 'ctx',
      leaseVersion: 1,
      replaySessionId: 'replay',
      captureFileId: 'file',
      eventId: 5,
      replacementCount: 0,
      replacementFingerprint: '0'.repeat(64),
      processIdentity,
    },
  };
  expect(await host.inspectRecovery(point, binding)).toMatchObject({
    cause: { code: 'native_failure' },
    observed: { daemon: { state: 'alive', pid: 10 }, worker: { state: 'alive', pid: 11 } },
    classification: { decision: 'keep' },
  });
  expect(mock.status).toHaveBeenCalledWith(expect.objectContaining({ contextId: 'ctx', settings: cli }));
  const guard = host.recoveryGuard(1);
  await host.reopenAfterFailure(destination, binding, undefined, () => {}, guard, {
    classification: { decision: 'keep', reason: 'verified-processes-live' },
    processes: processIdentity,
  });
  expect(mock.close).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 's' }),
    expect.objectContaining({ binding, expectedGeneration: 3 }),
  );
  expect(mock.prepareDevice).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: 'local' }),
    expect.objectContaining({ binding, turnId: 't' }),
  );
  expect(mock.open).toHaveBeenCalledWith(
    expect.objectContaining({ inputId: 'a' }),
    expect.objectContaining({ expectedGeneration: 5, expectedCaptureSha256: 'a'.repeat(64) }),
  );
  mock.permission.mockReturnValue({ revision: 2, mode: 'custom' });
  expect(guard).toThrow('GPU_RECOVERY_PERMISSION_CHANGED');
  mock.status.mockResolvedValueOnce(stuckContextStatus());
  expect(await host.inspectRecovery(point, binding)).toMatchObject({
    classification: { decision: 'rebuild', reason: 'worker-exited', lost: { workers: [{ pid: 11 }] } },
  });
  const replaced = liveContextStatus();
  mock.status.mockResolvedValueOnce({
    ...replaced,
    workers: { ...replaced.workers, renderdoc: { ...replaced.workers.renderdoc, pid: 99 } },
  });
  expect(await host.inspectRecovery(point, binding)).toMatchObject({
    classification: { decision: 'quarantined', code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED' },
  });
  // Attempts are counted from this turn's signed receipts, not from the controller's memory.
  mock.attempts.mockReturnValueOnce({ attempts: 2, failed: 1 });
  mock.status.mockResolvedValueOnce(stuckContextStatus());
  expect(await host.inspectRecovery(point, binding)).toMatchObject({
    classification: { decision: 'quarantined', code: 'GPU_RECOVERY_BUDGET_EXHAUSTED' },
  });
  expect(mock.attempts).toHaveBeenLastCalledWith('s', 'p', destination, 't');
});
afterEach(() => {
  clearGpuContextLeases();
  setGpuInteractionLock('s', 't', false);
});
function fixture() {
  const lease = setGpuRuntimeContextForSession(
    's',
    {
      contextId: 'ctx',
      runtimeOwner: 'owner',
      ownerLeaseId: 'lease',
      backend: 'local',
      deviceId: 'local',
      replaySessionId: 'replay',
      captureFileId: 'file',
      updatedAt: 1,
    },
    { projectId: 'p' },
  )!;
  const binding = freezeGpuTurnBinding(cli, [], lease);
  const turn = new TurnHandle({ sessionKey: 's', turnId: 't', generation: 1 });
  setGpuInteractionLock('s', 't', true);
  return {
    host: createApprovedCaptureHost({
      sessionId: 's',
      projectId: 'p',
      approved: { offer, investigation: contract },
      turn,
    }),
    binding,
  };
}

it('verifies the registered bytes, device, projection and native snapshot before a capture change', async () => {
  const { host, binding } = fixture();
  host.assertPlan();
  expect(await host.snapshot(binding)).toMatchObject({ ...destination, native: { eventId: 5 } });
  mock.verifyInput.mockResolvedValueOnce('b'.repeat(64));
  await expect(host.verifyDestination(destination)).rejects.toThrow('GPU_APPROVED_CAPTURE_CHANGED');
  mock.state.mockReturnValueOnce({
    phase: 'ready',
    generation: 3,
    inputId: 'a',
    captureHash: 'a'.repeat(64),
    replayDeviceId: 'local',
    preparation: { targetDeviceId: 'local', phase: 'ready' },
    appliedEventId: 4,
    observation: {},
    target: null,
    isFinalOutput: false,
  });
  await expect(host.snapshot(binding)).rejects.toThrow('native and displayed event positions differ');
  await host.open(destination, binding, undefined, () => {});
  expect(mock.open).toHaveBeenCalledWith(
    expect.objectContaining({ inputId: 'a', filePath: '/project/a.rdc' }),
    expect.objectContaining({ binding, expectedCaptureSha256: 'a'.repeat(64), expectedGeneration: 3 }),
  );
});

it('refuses switching while a child or experiment is active and detects plan drift', async () => {
  const { host } = fixture();
  mock.active.mockResolvedValueOnce([{ id: 'child' }]);
  await expect(host.quiescent()).rejects.toThrow('GPU_SWITCH_CHILD_ACTIVE');
  mock.entries.mockReturnValueOnce([{ artifactId: 'experiment', status: 'draft' }]);
  mock.readRecord.mockReturnValueOnce({ record: { status: 'running', experimentId: 'experiment' } });
  await expect(host.quiescent()).rejects.toThrow('GPU_SWITCH_EXPERIMENT_OPEN');
  // Recovery does not wait for the model: the open experiment is reported as interrupted with the process.
  mock.entries.mockReturnValueOnce([{ artifactId: 'experiment', status: 'draft' }]);
  mock.readRecord.mockReturnValueOnce({ record: { status: 'running', experimentId: 'experiment' } });
  expect(await host.quiescent('recovery')).toEqual({
    openExperiments: [{ experimentId: 'experiment', status: 'running' }],
  });
  mock.parsePlan.mockReturnValueOnce({ ...contract, mission: 'debugger' });
  expect(() => host.assertPlan()).toThrow('APPROVED_PLAN_CHANGED');
});
