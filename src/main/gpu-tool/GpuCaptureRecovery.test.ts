import { beforeEach, expect, it, vi } from 'vitest';
import { stuckContextStatus } from '../testing/gpuContextStatusFixture';
import { currentProcessIdentity } from '../platform/process';
import { setGpuInteractionLock } from './GpuOperationCoordinator';

const mock = vi.hoisted(() => ({
  pending: vi.fn(),
  write: vi.fn(),
  session: vi.fn(),
  project: vi.fn(),
  verify: vi.fn(),
  snapshot: vi.fn(),
  opened: vi.fn(),
  binding: vi.fn(),
  deviceOwner: vi.fn(),
  clear: vi.fn(),
  prepare: vi.fn(),
  open: vi.fn(),
  restore: vi.fn(),
  device: vi.fn(),
  catalog: vi.fn(),
  lease: vi.fn(),
  owner: vi.fn(),
  native: vi.fn(),
  daemons: vi.fn(),
  status: vi.fn(),
  ledger: vi.fn(),
  observed: vi.fn(),
}));
vi.mock('./GpuSessionService', () => ({
  gpuSessionService: {
    snapshotReplayForSession: mock.snapshot,
    snapshotOpenedCaptureForSession: mock.opened,
    recoveryBinding: mock.binding,
    getDeviceOwner: mock.deviceOwner,
    clearOpenedCaptureForSession: mock.clear,
    prepareAgentDevice: mock.prepare,
    openProjectInput: mock.open,
    restoreAgentPosition: mock.restore,
  },
}));
vi.mock('../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession: mock.session },
  projectWorkspaceStore: { getProjectById: mock.project },
}));
vi.mock('./prepareInvestigationPlan', () => ({ verifyPlanInput: mock.verify }));
vi.mock('../settings/settings-core/SettingsService', () => ({
  settingsService: { snapshot: () => ({ revision: 1, user: { tooling: { gpuCli: cli } } }) },
}));
vi.mock('./withGpuHostRuntimeEnv', () => ({ withGpuHostRuntimeEnv: (value: unknown) => value }));
vi.mock('./captures/ReplayDeviceService', () => ({ replayDeviceService: { getDeviceById: mock.device } }));
vi.mock('./GpuCliInvokerService', () => ({ gpuCliInvokerService: { loadCatalog: mock.catalog } }));
vi.mock('./GpuRuntimeContextRegistry', () => ({
  getGpuContextLease: mock.lease,
  assertGpuContextLeaseOwnership: mock.owner,
}));
vi.mock('./GpuSwitchSnapshot', () => ({ readGpuSwitchSnapshot: mock.native }));
vi.mock('../runtime/LifecycleLedger', () => ({ lifecycleLedger: { record: mock.ledger } }));
vi.mock('./GpuContextStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./GpuContextStatus')>()),
  readGpuContextStatus: mock.status,
}));
vi.mock('./OwnedGpuDaemonRegistry', () => ({
  listOwnedGpuDaemons: mock.daemons,
  gpuContextProcessesExited: () => false,
  ownsGpuContextDaemon: () => false,
  releaseFaultedGpuContext: () => undefined,
}));
vi.mock('./GpuProcessIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./GpuProcessIdentity')>()),
  observedGpuProcessIdentity: mock.observed,
}));
vi.mock('./GpuLifecycleReceipts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./GpuLifecycleReceipts')>()),
  gpuLifecycleReceipts: { pending: mock.pending, write: mock.write },
}));

import { captureRecoveryStatus, recoverSessionCapture } from './GpuCaptureRecovery';

import { freezeGpuTurnBinding } from './GpuTurnBindings';
const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};
const processIdentity = {
  status: 'available',
  daemon: { pid: 10, start_generation: 'windows-filetime:1' },
  worker: { pid: 11, start_generation: 'windows-filetime:2' },
};
const native = {
  contextId: 'old',
  leaseVersion: 1,
  replaySessionId: 'replay',
  captureFileId: 'file',
  eventId: 42,
  replacementCount: 0,
  replacementFingerprint: '0'.repeat(64),
  processIdentity,
};
const original = {
  inputId: 'a',
  contentSha256: 'a'.repeat(64),
  deviceId: 'local',
  native,
  target: null,
  isFinalOutput: false,
};
const ref = { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'b'.repeat(64)}` };
const baseline = {
  event: 'baseline',
  sessionId: 's',
  projectId: 'p',
  turnId: 't',
  operationId: 'op',
  planUri: 'session://plans/p.md',
  planHash: 'c'.repeat(64),
  recordedAt: 1,
  original,
};
const scope = { projectId: 'p', sessionId: 's', bindingGeneration: 0 };
const byUser = { kind: 'user', bindingGeneration: 0 } as const;
let state: Record<string, unknown>;
let lease: Record<string, unknown> | null;
let opened: Record<string, unknown> | null;
let unresolved: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  setGpuInteractionLock('s', 'foreign', false);
  state = {
    ...scope,
    generation: 0,
    phase: 'closed',
    contextId: null,
    inputId: null,
    captureHash: null,
    replayDeviceId: null,
    preparation: { phase: 'idle', targetDeviceId: null },
    observation: null,
    target: null,
    isFinalOutput: false,
    appliedEventId: null,
  };
  lease = null;
  opened = null;
  unresolved = true;
  mock.pending.mockImplementation((_session, _project, accepts = () => true) =>
    unresolved && accepts(baseline, ref)
      ? { baseline, ref, count: 1, identities: [{ contextId: 'old', processIdentity, stopped: true }] }
      : null,
  );
  mock.write.mockImplementation(() => {
    unresolved = false;
  });
  mock.session.mockReturnValue({ projectId: 'p' });
  mock.project.mockReturnValue({
    inputs: [{ inputId: 'a', fileName: 'a.rdc', filePath: '/project/a.rdc', contentSha256: 'a'.repeat(64) }],
  });
  mock.verify.mockResolvedValue('a'.repeat(64));
  mock.device.mockReturnValue({ id: 'local', type: 'local', status: 'online' });
  mock.catalog.mockResolvedValue({ tools: [] });
  mock.daemons.mockReturnValue([]);
  mock.observed.mockReturnValue(null);
  mock.deviceOwner.mockReturnValue(null);
  mock.snapshot.mockImplementation(() => structuredClone(state));
  mock.opened.mockImplementation(() => opened);
  mock.lease.mockImplementation(() => lease);
  mock.owner.mockImplementation(() => lease);
  mock.binding.mockImplementation(() => (state.contextId ? freezeGpuTurnBinding(cli, [], lease as never) : null));
  mock.prepare.mockImplementation(async (_request, authority) => {
    authority.assertAuthorized();
    state = { ...state, generation: 1, preparation: { phase: 'ready', targetDeviceId: 'local' } };
    return { success: true, state: structuredClone(state) };
  });
  mock.open.mockImplementation(async () => {
    lease = {
      contextId: 'new',
      version: 2,
      ownerSessionId: 's',
      ownerProjectId: 'p',
      runtimeContext: { captureFileId: 'file-new', replaySessionId: 'replay-new' },
    };
    opened = { contextId: 'new', inputId: 'a' };
    state = {
      ...state,
      generation: 2,
      phase: 'ready',
      contextId: 'new',
      inputId: 'a',
      captureHash: 'a'.repeat(64),
      replayDeviceId: 'local',
      observation: {},
      appliedEventId: 9,
      target: null,
      isFinalOutput: false,
    };
  });
  mock.restore.mockImplementation(async () => {
    state = { ...state, appliedEventId: 42 };
  });
  mock.native.mockImplementation(async () => ({
    ...native,
    contextId: 'new',
    leaseVersion: 2,
    replaySessionId: 'replay-new',
    captureFileId: 'file-new',
    eventId: state.appliedEventId,
  }));
  mock.clear.mockImplementation(async () => {
    state = { ...state, generation: Number(state.generation) + 1, contextId: null };
    lease = null;
    opened = null;
    return true;
  });
});

it('reopens and verifies the saved capture and position only after the user requests recovery', async () => {
  expect(captureRecoveryStatus(scope)).toMatchObject({
    kind: 'restore',
    pendingCount: 1,
    original: { fileName: 'a.rdc', eventId: 42 },
  });
  expect(mock.prepare).not.toHaveBeenCalled();
  const result = await recoverSessionCapture(scope, byUser);
  expect(result.appliedEventId).toBe(42);
  expect(mock.prepare).toHaveBeenCalledOnce();
  expect(mock.open).toHaveBeenCalledOnce();
  expect(mock.restore).toHaveBeenCalledOnce();
  expect(mock.write).toHaveBeenCalledWith(
    expect.objectContaining({ event: 'resolved', baseline: ref, observed: expect.objectContaining({ inputId: 'a' }) }),
  );
  expect(captureRecoveryStatus(scope)).toBeNull();
});

it('preserves the current replay when input identity changed or an old process may still be alive', async () => {
  mock.verify.mockResolvedValueOnce('d'.repeat(64));
  await expect(recoverSessionCapture(scope, byUser)).rejects.toThrow('GPU_RECOVERY_INPUT_CHANGED');
  expect(mock.clear).not.toHaveBeenCalled();
  expect(mock.prepare).not.toHaveBeenCalled();
  const withDaemon = (start_generation: string) => ({
    baseline,
    ref,
    count: 1,
    identities: [
      {
        contextId: 'old',
        stopped: false,
        processIdentity: { ...processIdentity, daemon: { pid: process.pid, start_generation } },
      },
    ],
  });
  mock.pending.mockReturnValue(withDaemon(currentProcessIdentity().birth));
  await expect(recoverSessionCapture(scope, byUser)).rejects.toThrow('GPU_RECOVERY_OLD_PROCESS_UNCONFIRMED');
  expect(mock.clear).not.toHaveBeenCalled();
  expect(mock.write).not.toHaveBeenCalled();
  // The same pid under another birth is a reused pid: the recorded daemon has exited.
  mock.pending.mockReturnValue(withDaemon('windows-filetime:1'));
  await expect(recoverSessionCapture(scope, byUser)).resolves.toMatchObject({ appliedEventId: 42 });
});

it('does not take over an active turn or accept a stale UI generation', async () => {
  setGpuInteractionLock('s', 'foreign', true);
  try {
    await expect(recoverSessionCapture(scope, byUser)).rejects.toThrow('GPU_INTERACTION_LOCKED');
  } finally {
    setGpuInteractionLock('s', 'foreign', false);
  }
  await expect(recoverSessionCapture(scope, { kind: 'user', bindingGeneration: 7 })).rejects.toThrow(
    'GPU_BINDING_CHANGED',
  );
  expect(mock.prepare).not.toHaveBeenCalled();
});

it('closes a quarantined replay only when the shared admission explains its processes', async () => {
  state = {
    ...state,
    phase: 'error',
    contextId: 'old',
    inputId: 'a',
    captureHash: 'a'.repeat(64),
    replayDeviceId: 'local',
  };
  lease = {
    contextId: 'old',
    version: 1,
    ownerSessionId: 's',
    ownerProjectId: 'p',
    quarantineReason: 'worker stuck',
    runtimeContext: { captureFileId: 'file', replaySessionId: 'replay' },
  };
  const replaced = stuckContextStatus();
  replaced.workers.renderdoc = { ...replaced.workers.renderdoc, state: 'alive', pid: 12 };
  replaced.worker_lifecycle = [];
  replaced.sessions[0]!.recovery.worker_exit = null;
  mock.status.mockResolvedValueOnce(replaced);
  await expect(recoverSessionCapture(scope, byUser)).rejects.toThrow('GPU_RECOVERY_PROCESS_UNEXPLAINED');
  expect(mock.clear).not.toHaveBeenCalled();
  expect(mock.ledger).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: 'recovery_step',
      step: 'user-restore-classified',
      decision: 'quarantined',
      errorCode: 'GPU_RECOVERY_PROCESS_UNEXPLAINED',
    }),
  );
  mock.status.mockResolvedValueOnce(stuckContextStatus());
  expect((await recoverSessionCapture(scope, byUser)).appliedEventId).toBe(42);
  expect(mock.clear).toHaveBeenCalledOnce();
  expect(mock.status).toHaveBeenLastCalledWith(expect.objectContaining({ contextId: 'old' }));
  expect(mock.ledger).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'rebuild' }));
});

it('rebuilds a quarantined replay with no signed baseline for the owning turn before its model starts', async () => {
  unresolved = false;
  state = {
    ...state,
    phase: 'error',
    contextId: 'old',
    inputId: 'a',
    captureHash: 'a'.repeat(64),
    replayDeviceId: 'local',
  };
  lease = {
    contextId: 'old',
    version: 1,
    ownerSessionId: 's',
    ownerProjectId: 'p',
    quarantineReason: 'worker stuck',
    runtimeContext: { captureFileId: 'file', replaySessionId: 'replay' },
  };
  mock.observed.mockReturnValue(processIdentity);
  expect(captureRecoveryStatus(scope)).toEqual({
    kind: 'rebuild',
    input: { inputId: 'a', fileName: 'a.rdc', deviceId: 'local' },
  });
  mock.status.mockResolvedValueOnce(stuckContextStatus());
  // The turn recovers under its own lock; nothing else may hold the session meanwhile.
  await expect(recoverSessionCapture(scope, { kind: 'turn', turnId: 'turn-1', baseline: null })).rejects.toThrow(
    'GPU_RECOVERY_OWNER_INVALID',
  );
  setGpuInteractionLock('s', 'turn-1', true);
  try {
    mock.status.mockResolvedValueOnce(stuckContextStatus());
    const result = await recoverSessionCapture(scope, { kind: 'turn', turnId: 'turn-1', baseline: null });
    expect(result).toMatchObject({ phase: 'ready', contextId: 'new', inputId: 'a' });
    expect(mock.clear).toHaveBeenCalledOnce();
    expect(mock.open).toHaveBeenCalledOnce();
    expect(mock.write).not.toHaveBeenCalled();
    expect(mock.ledger).toHaveBeenLastCalledWith(expect.objectContaining({ decision: 'rebuild' }));
  } finally {
    setGpuInteractionLock('s', 'turn-1', false);
  }
  await expect(recoverSessionCapture(scope, { kind: 'turn', turnId: 'turn-1', baseline: null })).rejects.toThrow(
    'GPU_RECOVERY_NOT_REQUIRED',
  );
});

it('gives a turn exactly the recovery it names while an older entry stays for the person', async () => {
  const asTurn = (entry: typeof ref | null) => ({ kind: 'turn', turnId: 'turn-1', baseline: entry }) as const;
  setGpuInteractionLock('s', 'turn-1', true);
  try {
    // Nothing is faulted, so a turn that does not answer for the entry has nothing to recover.
    await expect(recoverSessionCapture(scope, asTurn(null))).rejects.toThrow('GPU_RECOVERY_NOT_REQUIRED');
    state = {
      ...state,
      phase: 'error',
      contextId: 'current',
      inputId: 'a',
      captureHash: 'a'.repeat(64),
      replayDeviceId: 'local',
    };
    opened = { contextId: 'current', inputId: 'a' };
    await recoverSessionCapture(scope, asTurn(null));
    expect(mock.open).toHaveBeenCalledOnce();
    expect(mock.restore).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
    expect(captureRecoveryStatus(scope)).toMatchObject({ kind: 'restore', original: { eventId: 42 } });

    await recoverSessionCapture(scope, asTurn(ref));
    expect(mock.write).toHaveBeenCalledWith(expect.objectContaining({ event: 'resolved', baseline: ref }));
  } finally {
    setGpuInteractionLock('s', 'turn-1', false);
  }
});
