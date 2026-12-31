import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  bindGpuTurn,
  freezeGpuTurnBinding,
  getGpuTurnBinding,
  type GpuLeaseIdentity,
} from '../../gpu-tool/GpuTurnBindings';
import { noteGpuProcessIdentity } from '../../gpu-tool/GpuProcessIdentity';
import { GpuLifecycleReceipts } from '../../gpu-tool/GpuLifecycleReceipts';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { createInvestigationHarness } from '../../testing/investigationTestFixtures';
import { TaskRegistry } from '../tasks/TaskRegistry';
import { FileTaskStore } from '../tasks/TaskStore';
import { TurnHandle } from './TurnCoordinator';
import { ApprovedCaptureController } from './ApprovedCaptureController';
import { createGpuTool } from './GpuTool';
import type { ApprovedCaptureHost } from './ApprovedCaptureHostContract';
import type { GpuLifecyclePoint, GpuLifecycleReceipt } from '../../gpu-tool/GpuLifecycleReceipts';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { LifecycleEvent } from '../../runtime/LifecycleLedger';

const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};
function point(inputId: string, eventId: number): GpuLifecyclePoint {
  const n = inputId === 'a' ? 1 : 2;
  return {
    inputId,
    contentSha256: inputId.repeat(64),
    deviceId: 'device',
    target: { textureId: 'target', outputSlot: 0 },
    isFinalOutput: false,
    native: {
      contextId: `context-${inputId}`,
      leaseVersion: n,
      replaySessionId: `replay-${inputId}`,
      captureFileId: `file-${inputId}`,
      eventId,
      replacementCount: 0,
      replacementFingerprint: '0'.repeat(64),
      processIdentity: {
        status: 'available' as const,
        daemon: { pid: n * 10, start_generation: 'windows-filetime:1' },
        worker: { pid: n * 10 + 1, start_generation: 'windows-filetime:2' },
      },
    },
  };
}
function fixture(entry: 'direct' | 'mission' | 'cross-capture' = 'cross-capture') {
  const turn = new TurnHandle({ sessionKey: 's', turnId: 't', generation: 1 });
  turn.runtimePlan = { fingerprint: '1'.repeat(24) } as EffectiveRuntimePlan;
  let current: GpuLifecyclePoint | null = point('a', 42);
  // The owning lease the binding froze; a test that models a rebuilt replay moves it with `rebind`. A turn without a
  // plan is given a controller only over a replay it owns.
  let lease: GpuLeaseIdentity | null = entry === 'direct' ? leaseOf(current) : null;
  const firstBinding = freezeGpuTurnBinding(cli, [], lease);
  bindGpuTurn(turn.runtimePlan, firstBinding);
  let quarantined: { contextId: string; leaseVersion: number } | null = null;
  let sequence = 1;
  const receipts: GpuLifecycleReceipt[] = [];
  const ledger: LifecycleEvent[] = [];
  const host: ApprovedCaptureHost = {
    assertPlan: vi.fn(),
    pendingRecord: vi.fn(() => null),
    quarantinedContext: vi.fn(() => quarantined),
    sessionFaulted: vi.fn(() => false),
    recoverSession: vi.fn(async () => {}),
    bindingCurrent: vi.fn((binding) => sameLease(binding.identity, lease)),
    prepareReceipts: vi.fn(),
    quiescent: vi.fn(async () => ({ openExperiments: [] })) as ApprovedCaptureHost['quiescent'],
    snapshot: vi.fn(async () => (current ? structuredClone(current) : null)),
    verifyDestination: vi.fn(async () => {}),
    compare: vi.fn<ApprovedCaptureHost['compare']>(async (live, other) => ({
      result: { identical: false },
      inputs: {
        left: { inputId: live.inputId, fileName: 'left.rdc', contentSha256: live.contentSha256 },
        right: { inputId: other.inputId, fileName: 'right.rdc', contentSha256: other.contentSha256 },
      },
    })),
    open: vi.fn(async (destination, _binding, _signal, onStopped) => {
      if (current) onStopped(current.native.contextId);
      current = point(destination.inputId, 9);
    }),
    close: vi.fn(async (_binding, _signal, onStopped) => {
      if (current) onStopped(current.native.contextId);
      current = null;
    }),
    restorePosition: vi.fn(async (original) => {
      // Moving the position keeps the replay's own native identity.
      current = current
        ? { ...structuredClone(original), native: { ...current.native, eventId: original.native.eventId } }
        : structuredClone(original);
    }),
    recoveryGuard: vi.fn(() => () => {}),
    joinRecoveryChild: vi.fn(async () => {}),
    inspectRecovery: vi.fn(async (original) => ({
      cause: { operation: 'test.run', argsFingerprint: 'e'.repeat(64), code: 'native_failure' },
      observed: {
        source: 'daemon' as const,
        daemon: { state: 'alive' as const, ...original.native.processIdentity.daemon },
        worker: { state: 'alive' as const, ...original.native.processIdentity.worker },
        replaySession: { isLive: true, requiresRestart: false, workerExit: null },
      },
      classification: { decision: 'keep' as const, reason: 'verified-processes-live' as const },
      attempts: 0,
    })) as ApprovedCaptureHost['inspectRecovery'],
    reopenAfterFailure: vi.fn(async (destination, _binding, _signal, onStopped) => {
      if (current) onStopped(current.native.contextId);
      quarantined = null;
      current = point(destination.inputId, 9);
      current.native.contextId += '-reopened';
      current.native.leaseVersion += 10;
      current.native.replaySessionId += '-reopened';
      current.native.captureFileId += '-reopened';
    }),
    reprepare: vi.fn(async (previous) => {
      const plan = { ...previous.plan, fingerprint: String(++sequence).repeat(24) } as EffectiveRuntimePlan;
      const binding = freezeGpuTurnBinding(cli, [], lease);
      bindGpuTurn(plan, binding);
      return { plan, prompt: previous.prompt, binding };
    }),
    appendEpoch: vi.fn(async (epoch) => {
      const match = /^session:\/\/tool-outputs\/(\d+)\.json$/.exec(epoch.receipt.uri);
      const receipt = match ? receipts[Number(match[1]) - 1] : undefined;
      if (
        !receipt ||
        receipt.event !== 'transition' ||
        receipt.previousFingerprint !== epoch.previousFingerprint ||
        receipt.runtimeFingerprint !== epoch.runtimeFingerprint ||
        receipt.recordedAt !== epoch.recordedAt
      ) {
        throw new Error('TASK_EXECUTION_REQUIREMENTS: invalid or unsigned runtime identity transition.');
      }
    }),
    writeReceipt: vi.fn((receipt) => {
      receipts.push(receipt);
      return { uri: `session://tool-outputs/${receipts.length}.json`, expectedHash: `sha256:${'a'.repeat(64)}` };
    }),
    quarantineChanged: vi.fn(),
  };
  const controller = new ApprovedCaptureController({
    sessionId: 's',
    projectId: 'p',
    planUri: entry === 'direct' ? null : 'session://plans/p.md',
    planHash: entry === 'direct' ? null : 'f'.repeat(64),
    captureScope:
      entry === 'cross-capture'
        ? {
            projectId: 'p',
            deviceId: 'device',
            comparisonGoal: 'compare',
            inputs: [
              { inputId: 'a', fileName: 'a.rdc', contentSha256: 'a'.repeat(64) },
              { inputId: 'b', fileName: 'b.rdc', contentSha256: 'b'.repeat(64) },
            ],
          }
        : undefined,
    turn,
    host,
    ledger: { record: (event: LifecycleEvent) => ledger.push(event) > 0 },
  });
  return {
    ledger,
    controller,
    turn,
    host,
    receipts,
    setCurrent: (value: GpuLifecyclePoint | null) => {
      current = value;
    },
    quarantine: (value: { contextId: string; leaseVersion: number } | null) => {
      quarantined = value;
    },
    rebind: (value: GpuLifecyclePoint) => {
      lease = leaseOf(value);
    },
    /** Observation through a binding that no longer owns the replay fails, as `readGpuSwitchSnapshot` does. */
    strictSnapshot: () => {
      const observe = host.snapshot;
      host.snapshot = vi.fn(async (binding, signal) => {
        if (!sameLease(binding.identity, lease)) throw new Error('GPU_SWITCH_BINDING_CHANGED: stale binding.');
        return observe(binding, signal);
      });
    },
  };
}

function leaseOf(value: GpuLifecyclePoint): GpuLeaseIdentity {
  return {
    contextId: value.native.contextId,
    version: value.native.leaseVersion,
    ownerSessionId: 's',
    runtimeContext: { captureFileId: value.native.captureFileId, replaySessionId: value.native.replaySessionId },
  };
}
function sameLease(left: GpuLeaseIdentity | null, right: GpuLeaseIdentity | null): boolean {
  return left === null || right === null
    ? left === right
    : left.contextId === right.contextId && left.version === right.version;
}

it.each(['direct', 'mission'] as const)(
  'restores the signed entry via gpu on a %s turn without cross-capture scope',
  async (entry) => {
    const f = fixture(entry);
    const { resolver, sessionPath } = createInvestigationHarness('gpu-entry-', { sessionId: 's' });
    const receipts = new GpuLifecycleReceipts(resolver, () => 'fixture-key');
    f.host.writeReceipt = (receipt) => receipts.write(receipt);
    const ctx = {
      sessionId: 's',
      projectId: 'p',
      turnId: 't',
      agentId: 'general',
      accessCeiling: 'full' as const,
      projectRootPath: '.',
      workspaceRoot: '.',
      gpuBinding: getGpuTurnBinding(f.turn.runtimePlan!),
      captureControl: f.controller,
    };
    const tool = createGpuTool('s', 'p', {
      access: 'mutate',
      operations: 'none',
      discovery: 'full',
      actions: ['capture_restore', 'capture_recover', 'capture_select'],
    });
    try {
      await f.controller.initialize();
      expect(receipts.pending('s', 'p')?.baseline).toMatchObject({
        original: point('a', 42),
        planUri: entry === 'direct' ? null : 'session://plans/p.md',
      });
      f.setCurrent(point('a', 17));
      expect(await f.controller.recordTerminalRestoration()).toBe(false);
      const denied = await tool.execute('other', { action: 'capture_select', inputId: 'b' }, undefined, undefined, ctx);
      expect(denied.details).toMatchObject({ code: 'GPU_CAPTURE_NOT_APPROVED' });
      const restored = await tool.execute('back', { action: 'capture_restore' }, undefined, undefined, ctx);
      expect(restored.details).toMatchObject({
        changed: true,
        restoration: { restored: true, current: point('a', 42), terminalReceiptPending: true },
      });
      expect(f.host.open).not.toHaveBeenCalled();
      expect(await f.controller.recordTerminalRestoration()).toBe(true);
      expect(receipts.pending('s', 'p')).toBeNull();
      f.setCurrent(point('b', 17));
      const drifted = await tool.execute('drifted', { action: 'capture_restore' }, undefined, undefined, ctx);
      expect(drifted.details).toMatchObject({ code: 'GPU_RESTORE_OWNER_INVALID' });
      expect(f.host.open).not.toHaveBeenCalled();
      expect(f.host.close).not.toHaveBeenCalled();
    } finally {
      rmSync(sessionPath, { recursive: true, force: true });
    }
  },
);

it('binds the frozen input content and device to the current lease', async () => {
  const f = fixture();
  const identity = {
    ownerSessionId: 's',
    contextId: 'context-a',
    version: 1,
    runtimeContext: { replaySessionId: 'replay-a', captureFileId: 'file-a' },
  };
  await f.controller.initialize();
  expect(f.controller.coversBoundReplay(identity)).toBe(true);
  expect(f.controller.coversBoundReplay({ ...identity, version: 2 })).toBe(false);
  for (const change of [{ inputId: 'other' }, { deviceId: 'other' }, { contentSha256: 'c'.repeat(64) }]) {
    const other = fixture();
    other.setCurrent({ ...point('a', 42), ...change });
    await other.controller.initialize();
    expect(other.controller.coversBoundReplay(identity)).toBe(false);
  }
});

it('switches only approved captures, records epochs, and restores the original event and target', async () => {
  const f = fixture();
  await f.controller.initialize();
  await expect(f.controller.select('unapproved')).rejects.toThrow(
    /GPU_CAPTURE_NOT_APPROVED.*input unapproved is not in the approved plan\. Planned inputs: a, b/,
  );
  expect(f.host.open).not.toHaveBeenCalled();
  expect(await f.controller.select('b')).toMatchObject({ changed: true, current: { inputId: 'b' } });
  expect(f.turn.runtimeEpochs).toHaveLength(1);
  expect(f.receipts.map((value) => value.event)).toEqual(['baseline', 'intent', 'daemon-stopped', 'transition']);
  expect(await f.controller.restore()).toMatchObject({ changed: true });
  expect(f.host.restorePosition).toHaveBeenCalledWith(
    expect.objectContaining({ inputId: 'a', native: expect.objectContaining({ eventId: 42 }) }),
    expect.anything(),
    undefined,
  );
  expect(f.turn.runtimeEpochs).toHaveLength(2);
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'transition',
    restored: true,
    to: { inputId: 'a', native: { eventId: 42 } },
  });
  expect(await f.controller.restore()).toEqual({ changed: false });
  expect(await f.controller.recordTerminalRestoration()).toBe(true);
  expect(f.receipts.at(-1)).toMatchObject({ event: 'resolved', observed: { inputId: 'a', native: { eventId: 42 } } });
});

it('refuses active replacements and suppresses a repeated failed transition without refreshing budgets', async () => {
  const f = fixture();
  await f.controller.initialize();
  const changed = point('a', 42);
  changed.native.replacementCount = 1;
  f.setCurrent(changed);
  await expect(f.controller.select('b')).rejects.toThrow(
    /GPU_SWITCH_REPLACEMENTS_ACTIVE.*1 shader replacement\(s\) are active.*shader\.revert_replacement/,
  );
  expect(f.host.open).not.toHaveBeenCalled();
  f.setCurrent(point('a', 42));
  vi.mocked(f.host.open).mockRejectedValueOnce(new Error('GPU_OPEN_FAILED: native replay failed'));
  await expect(f.controller.select('b')).rejects.toThrow('GPU_OPEN_FAILED');
  await expect(f.controller.select('b')).rejects.toThrow('GPU_SWITCH_REPEATED_FAILURE');
  expect(f.host.open).toHaveBeenCalledTimes(1);
  expect(f.receipts.at(-1)).toMatchObject({ event: 'failed', code: 'GPU_OPEN_FAILED' });
  expect(f.turn.runtimeEpochs).toHaveLength(0);
});

it('restores the signed entry through session recovery after a failed switch closed it, then signs it again', async () => {
  const f = fixture();
  await f.controller.initialize();
  vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
    onStopped('context-a');
    f.setCurrent(null);
    throw new Error('GPU_OPEN_FAILED: replaying hardware is incompatible with the capture');
  });
  await expect(f.controller.select('b')).rejects.toThrow('GPU_OPEN_FAILED');
  // With the entry closed and nothing opened, the host cannot verify any replay position until it is recovered.
  const observe = f.host.snapshot;
  let recovered = false;
  f.host.snapshot = vi.fn(async (binding, signal) => {
    if (!recovered) throw new Error('GPU_SWITCH_STATE_UNVERIFIED: no replay is open.');
    return observe(binding, signal);
  });
  const reopened = point('a', 42);
  reopened.native.contextId = 'context-a-recovered';
  vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
    recovered = true;
    f.setCurrent(reopened);
    f.rebind(reopened);
  });

  expect(await f.controller.restore()).toMatchObject({ changed: true });
  // This turn's own signed entry, whatever older one the session still holds.
  expect(f.host.recoverSession).toHaveBeenCalledExactlyOnceWith({
    uri: 'session://tool-outputs/1.json',
    expectedHash: `sha256:${'a'.repeat(64)}`,
  });
  expect(f.host.open).toHaveBeenCalledOnce();
  expect(f.turn.runtimeEpochs).toHaveLength(1);
  expect(f.receipts.slice(-3)).toMatchObject([
    { event: 'intent', from: null },
    { event: 'transition', restored: true, from: null, to: { native: { contextId: reopened.native.contextId } } },
    { event: 'baseline', original: { native: { contextId: reopened.native.contextId } } },
  ]);
  expect(await f.controller.restore()).toEqual({ changed: false });
  expect(await f.controller.recordTerminalRestoration()).toBe(true);
});

it('restores position without inventing a new runtime epoch when the capture did not change', async () => {
  const f = fixture();
  await f.controller.initialize();
  f.setCurrent(point('a', 7));
  expect(await f.controller.restore()).toMatchObject({ changed: true });
  expect(f.turn.runtimeEpochs).toHaveLength(0);
  expect(f.receipts.at(-1)).toMatchObject({ event: 'position-restored', to: { native: { eventId: 42 } } });
});

it('restores an entry with no target by reopening and verifying the same approved capture', async () => {
  const f = fixture();
  const original = point('a', 42);
  original.target = null;
  f.setCurrent(original);
  await f.controller.initialize();
  f.setCurrent(point('a', 7));
  const budget = f.turn.policyBudget;
  vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
    onStopped('context-a');
    const reopened = structuredClone(original);
    reopened.native.contextId = 'context-reopened';
    reopened.native.leaseVersion = 2;
    reopened.native.replaySessionId = 'replay-reopened';
    reopened.native.captureFileId = 'file-reopened';
    f.setCurrent(reopened);
  });
  expect(await f.controller.restore()).toMatchObject({ changed: true });
  expect(f.host.verifyDestination).toHaveBeenCalledWith({
    inputId: 'a',
    contentSha256: 'a'.repeat(64),
    deviceId: 'device',
  });
  expect(f.host.restorePosition).not.toHaveBeenCalled();
  expect(f.turn.policyBudget).toBe(budget);
  expect(f.turn.runtimeEpochs).toHaveLength(1);
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'transition',
    restored: true,
    to: { target: null, native: { contextId: 'context-reopened', eventId: 42 } },
  });
  expect(await f.controller.recordTerminalRestoration()).toBe(true);
});

it('does not claim a reopened empty-target entry was restored if its observed position differs', async () => {
  const f = fixture();
  const original = point('a', 42);
  original.target = null;
  f.setCurrent(original);
  await f.controller.initialize();
  f.setCurrent(point('a', 7));
  vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
    onStopped('context-a');
    const reopened = point('a', 9);
    reopened.native.contextId = 'context-reopened';
    f.setCurrent(reopened);
  });
  vi.mocked(f.host.restorePosition).mockResolvedValueOnce();
  await expect(f.controller.restore()).rejects.toThrow('GPU_RESTORE_UNCONFIRMED');
  expect(f.receipts.at(-1)).toMatchObject({ event: 'failed', code: 'GPU_RESTORE_UNCONFIRMED' });
  expect(f.host.quarantineChanged).toHaveBeenCalled();
});

it('exposes an immutable signed baseline only to the owning full-access General turn', async () => {
  const f = fixture();
  const owner = { sessionId: 's', projectId: 'p', turnId: 't', agentId: 'general', accessCeiling: 'full' } as const;
  expect(f.controller.restorationBaselineFor(owner)).toEqual({
    available: false,
    reason: 'GPU_INITIAL_STATE_UNVERIFIED',
  });
  await f.controller.initialize();
  const baseline = f.controller.restorationBaselineFor(owner);
  expect(baseline).toMatchObject({
    available: true,
    original: { inputId: 'a', native: { eventId: 42 } },
    receipt: { uri: 'session://tool-outputs/1.json', expectedHash: `sha256:${'a'.repeat(64)}` },
  });
  if (baseline?.available && baseline.original) baseline.original.native.eventId = 11;
  await f.controller.select('b');
  expect(f.controller.restorationBaselineFor(owner)).toMatchObject({
    available: true,
    original: { native: { eventId: 42 } },
  });
  for (const foreign of [
    { sessionId: 'foreign' },
    { projectId: 'foreign' },
    { turnId: 'foreign' },
    { agentId: 'analyzer' },
    { accessCeiling: 'read-only' },
  ] as const) {
    expect(f.controller.restorationBaselineFor({ ...owner, ...foreign })).toBeNull();
  }
});

it('distinguishes a verified empty baseline from an initialization failure', async () => {
  const owner = { sessionId: 's', projectId: 'p', turnId: 't', agentId: 'general', accessCeiling: 'full' } as const;
  const empty = fixture();
  empty.setCurrent(null);
  await empty.controller.initialize();
  expect(empty.controller.restorationBaselineFor(owner)).toMatchObject({
    available: true,
    original: null,
    receipt: { uri: expect.any(String) },
  });
  const failed = fixture();
  vi.mocked(failed.host.prepareReceipts).mockImplementationOnce(() => {
    throw new Error('signing failed');
  });
  await expect(failed.controller.initialize()).rejects.toThrow('signing failed');
  expect(failed.controller.restorationBaselineFor(owner)).toEqual({
    available: false,
    reason: 'GPU_INITIAL_STATE_UNVERIFIED',
  });
});

it('reports the live observed position against the frozen baseline without changing it', async () => {
  const f = fixture();
  await f.controller.initialize();
  f.setCurrent(point('a', 11));
  expect(await f.controller.restorationStatus()).toMatchObject({
    restored: false,
    original: { native: { eventId: 42 } },
    current: { native: { eventId: 11 } },
    receipt: { uri: 'session://tool-outputs/1.json' },
  });
  await f.controller.restore();
  expect(await f.controller.restorationStatus()).toMatchObject({
    restored: true,
    original: { native: { eventId: 42 } },
    current: { native: { eventId: 42 } },
  });
});

it('records a same-input recovery epoch with the signed admission decision', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.prepareRecovery(1);
  const recovered = await f.controller.recover();
  expect(recovered.current).toMatchObject({
    inputId: 'a',
    deviceId: 'device',
    native: { contextId: 'context-a-reopened' },
  });
  expect(f.receipts).toMatchObject([
    { event: 'baseline', original: { inputId: 'a' } },
    {
      event: 'intent',
      recovery: { cause: { operation: 'test.run', code: 'native_failure' }, observed: { daemon: { pid: 10 } } },
    },
    { event: 'daemon-stopped', contextId: 'context-a' },
    { event: 'transition', restored: false, from: { inputId: 'a' }, to: { inputId: 'a' } },
  ]);
  expect(f.receipts[1]).toMatchObject({ recovery: { classification: { decision: 'keep' } } });
  expect(f.turn.runtimeEpochs).toHaveLength(1);
});

it('verifies the entry position after recovery without claiming a terminal receipt early', async () => {
  const f = fixture();
  await f.controller.initialize();
  await f.controller.prepareRecovery(1);
  const recovered = await f.controller.recover();
  const returned = structuredClone(recovered.current);
  returned.native.eventId = 42;
  f.setCurrent(returned);
  expect(await f.controller.restore()).toEqual({ changed: false });
  expect(await f.controller.restorationStatus()).toMatchObject({
    restored: true,
    original: { native: { contextId: 'context-a', eventId: 42 } },
    current: { native: { contextId: 'context-a-reopened', eventId: 42 } },
    receipt: { uri: 'session://tool-outputs/1.json' },
  });
  expect(f.receipts.some((receipt) => receipt.event === 'resolved')).toBe(false);
  expect(await f.controller.recordTerminalRestoration()).toBe(true);
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'resolved',
    observed: { native: { contextId: 'context-a-reopened' } },
  });
});

it('does not reopen when the permission or verification guard fails', async () => {
  const f = fixture();
  await f.controller.initialize();
  vi.mocked(f.host.inspectRecovery).mockRejectedValueOnce(new Error('GPU_RECOVERY_IDENTITY_UNVERIFIED'));
  await f.controller.prepareRecovery(1);
  await expect(f.controller.recover()).rejects.toThrow('GPU_RECOVERY_IDENTITY_UNVERIFIED');
  expect(f.host.reopenAfterFailure).not.toHaveBeenCalled();
  vi.mocked(f.host.recoveryGuard).mockReturnValueOnce(() => {
    throw new Error('GPU_RECOVERY_PERMISSION_CHANGED');
  });
  await expect(f.controller.prepareRecovery(1)).rejects.toThrow('GPU_RECOVERY_PERMISSION_CHANGED');
  expect(f.receipts.map((value) => value.event)).toEqual(['baseline']);
});

it('has the host recover an earlier plan position or a faulted replay before signing its own baseline', async () => {
  const f = fixture();
  vi.mocked(f.host.pendingRecord).mockReturnValueOnce(pendingRecord('session://plans/other.md'));
  await f.controller.initialize();
  expect(f.host.recoverSession).toHaveBeenCalledExactlyOnceWith(pendingRecord().ref);
  // Restoring the earlier position on the same replay keeps the frozen binding: no new runtime identity.
  expect(f.host.reprepare).not.toHaveBeenCalled();
  expect(f.receipts.map((value) => value.event)).toEqual(['baseline']);
  expect(() => f.controller.assertLiveAccess()).not.toThrow();

  const faulted = fixture();
  vi.mocked(faulted.host.sessionFaulted).mockReturnValueOnce(true);
  vi.mocked(faulted.host.recoverSession).mockRejectedValueOnce(new Error('GPU_RECOVERY_PROCESS_UNEXPLAINED'));
  // A recovery that fails ends the turn before any tool runs; nothing is signed.
  await expect(faulted.controller.initialize()).rejects.toThrow('GPU_RECOVERY_PROCESS_UNEXPLAINED');
  expect(faulted.host.snapshot).not.toHaveBeenCalled();
  expect(faulted.receipts).toHaveLength(0);
  expect(() => faulted.controller.assertLiveAccess()).toThrow('GPU_INITIAL_STATE_UNVERIFIED');
});

const onLease =
  (lease?: { contextId: string; leaseVersion: number }) =>
  (entry: { original: GpuLifecyclePoint | null }): boolean =>
    !lease ||
    (entry.original?.native.contextId === lease.contextId && entry.original.native.leaseVersion === lease.leaseVersion);

function pendingRecord(planUri = 'session://plans/p.md') {
  const original = point('a', 42);
  return {
    baseline: {
      event: 'baseline' as const,
      sessionId: 's',
      projectId: 'p',
      turnId: 'earlier-turn',
      operationId: 'op',
      planUri,
      planHash: 'f'.repeat(64),
      recordedAt: 1,
      original,
    },
    ref: { uri: 'session://tool-outputs/earlier.json', expectedHash: `sha256:${'b'.repeat(64)}` },
    count: 1,
    identities: [],
    latest: point('a', 7),
  };
}

it.each(['faulted', 'pending'] as const)(
  'moves an approved execution onto the replay its start-of-turn recovery rebuilt (%s replay)',
  async (cause) => {
    const f = fixture();
    const { resolver, sessionPath } = createInvestigationHarness('gpu-start-rebuild-', { sessionId: 's' });
    const taskDir = mkdtempSync(path.join(tmpdir(), 'gpu-start-rebuild-tasks-'));
    const receipts = new GpuLifecycleReceipts(resolver, () => 'fixture-key');
    const registry = new TaskRegistry(
      new FileTaskStore(taskDir, {
        verifyRuntimeEpoch: async (epoch) => {
          const receipt = receipts.read('s', epoch.receipt);
          return receipt.event === 'transition' && receipt.runtimeFingerprint === epoch.runtimeFingerprint;
        },
      }),
    );
    const written: GpuLifecycleReceipt[] = [];
    f.host.writeReceipt = (receipt) => (written.push(receipt), receipts.write(receipt));
    f.host.appendEpoch = async (epoch) => {
      await registry.appendRuntimeEpochForTurn(f.turn.turnId, f.turn.generation, epoch);
    };
    const record = pendingRecord();
    if (cause === 'pending') vi.mocked(f.host.pendingRecord).mockReturnValueOnce(record);
    else vi.mocked(f.host.sessionFaulted).mockReturnValueOnce(true);
    const rebuilt = point('a', 42);
    rebuilt.native.contextId = 'context-a-rebuilt';
    rebuilt.native.leaseVersion = 5;
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      f.setCurrent(rebuilt);
      f.rebind(rebuilt);
    });
    f.strictSnapshot();
    try {
      const task = await registry.createTask('Inspect primary capture');
      const initialFingerprint = f.turn.runtimePlan!.fingerprint;
      const execution = await registry.startExecution(task.id, {
        mode: 'direct',
        frozenPlanRef: `turn:${f.turn.turnId}:generation:${f.turn.generation}`,
        preparation: {
          sessionId: 's',
          turnId: f.turn.turnId,
          runtimeFingerprint: initialFingerprint,
          skills: [],
          inputArtifacts: [],
          selectedTurnCount: null,
          requestsDomainCapability: true,
        },
      });
      f.turn.taskPreparation = execution.preparation!;

      await f.controller.initialize();

      expect(f.host.reprepare).toHaveBeenCalledOnce();
      expect(getGpuTurnBinding(f.turn.runtimePlan!)?.identity).toMatchObject({ contextId: 'context-a-rebuilt' });
      expect(f.turn.taskPreparation.runtimeFingerprint).toBe(f.turn.runtimePlan!.fingerprint);
      expect((await registry.getExecution(execution.id))?.runtimeEpochs).toEqual([
        expect.objectContaining({
          previousFingerprint: initialFingerprint,
          runtimeFingerprint: f.turn.runtimePlan!.fingerprint,
        }),
      ]);
      expect(written).toMatchObject([
        { event: 'intent', original: cause === 'pending' ? record.baseline.original : null, from: null },
        { event: 'transition', restored: cause === 'pending', to: { native: { contextId: 'context-a-rebuilt' } } },
        { event: 'baseline', original: { native: { contextId: 'context-a-rebuilt' } } },
      ]);
      expect(f.controller.readiness()).toEqual({ state: 'ready' });
      expect(f.controller.coversBoundReplay(leaseOf(rebuilt))).toBe(true);
    } finally {
      rmSync(sessionPath, { recursive: true, force: true });
      rmSync(taskDir, { recursive: true, force: true });
    }
  },
);

it('leaves a replay rebuilt at the start of a turn without an approved plan to the next turn', async () => {
  const f = fixture('direct');
  vi.mocked(f.host.sessionFaulted).mockReturnValueOnce(true);
  const rebuilt = point('a', 42);
  rebuilt.native.contextId = 'context-a-rebuilt';
  vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
    f.setCurrent(rebuilt);
    f.rebind(rebuilt);
  });
  // Without an execution offer the turn cannot record a runtime epoch, so it does not move to the new replay.
  await expect(f.controller.initialize()).rejects.toThrow('GPU_REPLAY_REBUILT_NEXT_TURN');
  expect(f.host.reprepare).not.toHaveBeenCalled();
  expect(f.receipts).toHaveLength(0);
});

describe('a turn without a capture scope beside an entry an earlier turn left on another replay', () => {
  it('works on the open replay and leaves that entry for the person to restore', async () => {
    const f = fixture('direct');
    const { resolver, sessionPath } = createInvestigationHarness('gpu-older-entry-', { sessionId: 's' });
    const receipts = new GpuLifecycleReceipts(resolver, () => 'fixture-key');
    const older = point('b', 42);
    older.native.contextId = 'context-before-restart';
    const unresolved = receipts.write({
      ...pendingRecord().baseline,
      planUri: null,
      planHash: null,
      original: older,
    });
    f.host.writeReceipt = (receipt) => receipts.write(receipt);
    f.host.pendingRecord = (lease) => receipts.pending('s', 'p', onLease(lease));
    try {
      await f.controller.initialize();
      expect(() => f.controller.assertLiveAccess()).not.toThrow();
      expect(f.controller.readiness()).toEqual({ state: 'ready' });
      expect(f.host.recoverSession).not.toHaveBeenCalled();

      // The turn closes its own entry; the older one is still there for Capture to offer.
      expect(await f.controller.recordTerminalRestoration()).toBe(true);
      expect(receipts.pending('s', 'p')).toMatchObject({ ref: unresolved, count: 1 });

      // An entry on the replay that is open is still restored first, though an older one is unresolved.
      const interrupted = receipts.write({
        ...pendingRecord().baseline,
        planUri: null,
        planHash: null,
        operationId: 'interrupted',
        recordedAt: Date.now(),
      });
      const next = fixture('direct');
      next.host.pendingRecord = f.host.pendingRecord;
      await next.controller.initialize();
      expect(next.host.recoverSession).toHaveBeenCalledExactlyOnceWith(interrupted);
    } finally {
      rmSync(sessionPath, { recursive: true, force: true });
    }
  });

  it('rebuilds the open replay when that one is faulted, not the one the entry names', async () => {
    const f = fixture('direct');
    const older = pendingRecord();
    older.baseline.original.native.contextId = 'context-before-restart';
    f.host.pendingRecord = (lease) => (onLease(lease)(older.baseline) ? older : null);
    vi.mocked(f.host.sessionFaulted).mockReturnValueOnce(true);
    const rebuilt = point('a', 42);
    rebuilt.native.contextId = 'context-a-rebuilt';
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      f.setCurrent(rebuilt);
      f.rebind(rebuilt);
    });
    await expect(f.controller.initialize()).rejects.toThrow('GPU_REPLAY_REBUILT_NEXT_TURN');
    expect(f.host.recoverSession).toHaveBeenCalledExactlyOnceWith(null);
  });
});

it('lets a quarantined lease recover first, then restores the entry position on the new lease', async () => {
  const f = fixture();
  await f.controller.initialize();
  f.quarantine({ contextId: 'context-a', leaseVersion: 1 });
  await expect(f.controller.restore()).rejects.toThrow('GPU_CONTEXT_QUARANTINED');
  expect(() => f.controller.assertLiveAccess()).toThrow('GPU_CONTEXT_QUARANTINED');
  expect(() => f.controller.assertLiveAccess(true)).not.toThrow();
  await f.controller.prepareRecovery(1);
  await f.controller.recover();
  expect(await f.controller.restore()).toMatchObject({ changed: true });
  const [restored, binding] = vi.mocked(f.host.restorePosition).mock.calls.at(-1)!;
  expect(restored.native.eventId).toBe(42);
  expect(binding).toBe(getGpuTurnBinding(f.turn.runtimePlan!));
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'position-restored',
    from: { native: { contextId: 'context-a-reopened' } },
  });
});

it('continues an earlier unresolved chain when a new turn meets its quarantined lease', async () => {
  const f = fixture();
  const owner = { sessionId: 's', projectId: 'p', turnId: 't', agentId: 'general', accessCeiling: 'full' } as const;
  const capabilities = resolveGpuToolCapabilities({
    agentId: 'general',
    accessCeiling: 'full',
    delegated: false,
    lease: 'quarantined',
    orchestratorOnly: true,
    captureScope: true,
  })!;
  const tool = createGpuTool('s', 'p', capabilities);
  const call = (action: 'capture_recover' | 'capture_restore') =>
    tool.execute(action, { action }, undefined, undefined, {
      ...owner,
      projectRootPath: '.',
      workspaceRoot: '.',
      gpuBinding: getGpuTurnBinding(f.turn.runtimePlan!),
      captureControl: f.controller,
    });
  f.quarantine({ contextId: 'context-a', leaseVersion: 1 });
  vi.mocked(f.host.pendingRecord).mockReturnValue(pendingRecord());
  await f.controller.initialize();
  expect(f.host.snapshot).not.toHaveBeenCalled();
  expect(() => f.controller.assertLiveAccess()).toThrow('GPU_CONTEXT_QUARANTINED');
  expect(f.controller.restorationBaselineFor(owner)).toMatchObject({
    available: true,
    original: { native: { eventId: 42 } },
    receipt: { uri: 'session://tool-outputs/earlier.json' },
  });
  expect((await call('capture_restore')).details).toMatchObject({ code: 'GPU_CONTEXT_QUARANTINED' });
  await f.controller.prepareRecovery(1);
  expect((await call('capture_recover')).isError).not.toBe(true);
  expect(f.host.reprepare).toHaveBeenCalledOnce();
  expect(f.host.inspectRecovery).toHaveBeenCalledWith(
    expect.objectContaining({ native: expect.objectContaining({ contextId: 'context-a', eventId: 7 }) }),
    expect.anything(),
    undefined,
  );
  expect(f.receipts.map((value) => [value.event, value.turnId])).toEqual([
    ['intent', 't'],
    ['daemon-stopped', 't'],
    ['transition', 't'],
  ]);
  expect(() => f.controller.assertLiveAccess()).not.toThrow();
  expect((await call('capture_restore')).details).toMatchObject({ restoration: { restored: true } });
  expect(await f.controller.recordTerminalRestoration()).toBe(true);
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'resolved',
    turnId: 'earlier-turn',
    baseline: { uri: 'session://tool-outputs/earlier.json' },
  });
});

it('recovers from the latest process identity a successful result reported, not the turn-start snapshot', async () => {
  const f = fixture();
  await f.controller.initialize();
  const reported = {
    status: 'available' as const,
    daemon: { pid: 10, start_generation: 'windows-filetime:1' },
    worker: { pid: 12, start_generation: 'windows-filetime:3' },
  };
  noteGpuProcessIdentity('context-a', reported);
  await f.controller.prepareRecovery(1);
  await f.controller.recover();
  expect(f.host.inspectRecovery).toHaveBeenCalledWith(
    expect.objectContaining({ native: expect.objectContaining({ processIdentity: reported }) }),
    expect.anything(),
    undefined,
  );
  expect(f.receipts.find((receipt) => receipt.event === 'intent')).toMatchObject({
    from: { native: { processIdentity: reported } },
  });
});

it('refuses an unexplained process change without reopening, signing or spending an attempt', async () => {
  const f = fixture();
  await f.controller.initialize();
  vi.mocked(f.host.inspectRecovery).mockResolvedValueOnce({
    cause: { operation: 'test.run', argsFingerprint: 'e'.repeat(64), code: 'worker_stuck' },
    observed: {
      source: 'daemon',
      daemon: { state: 'alive', pid: 10, start_generation: 'windows-filetime:1' },
      worker: { state: 'alive', pid: 99, start_generation: 'windows-filetime:9' },
      replaySession: { isLive: false, requiresRestart: true, workerExit: null },
    },
    classification: {
      decision: 'quarantined',
      code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED',
      reason: 'a worker change has no confirmed exit receipt of the verified worker.',
    },
    attempts: 1,
  });
  await f.controller.prepareRecovery(1);
  await expect(f.controller.recover()).rejects.toThrow('GPU_RECOVERY_PROCESS_UNEXPLAINED');
  expect(f.host.reopenAfterFailure).not.toHaveBeenCalled();
  expect(f.receipts.map((value) => value.event)).toEqual(['baseline']);
  expect(f.ledger).toEqual([
    {
      kind: 'recovery_step',
      sessionId: 's',
      step: 'classified',
      decision: 'quarantined',
      reason: 'attempt 2 of 2: a worker change has no confirmed exit receipt of the verified worker.',
      errorCode: 'GPU_RECOVERY_PROCESS_UNEXPLAINED',
    },
  ]);
});

it('records what a rebuild lost with the old process without claiming a rollback', async () => {
  const f = fixture();
  const original = point('a', 42);
  original.native.replacementCount = 1;
  original.native.replacementFingerprint = '9'.repeat(64);
  f.setCurrent(original);
  await f.controller.initialize();
  vi.mocked(f.host.quiescent).mockResolvedValueOnce({
    openExperiments: [{ experimentId: 'exp-1', status: 'running' }],
  });
  const worker = {
    pid: 11,
    start_generation: 'windows-filetime:2',
    reason: 'no_progress',
    traceId: 'trace',
    requestId: 'gpu-agent-1',
    stackLogPath: '/state/worker.log',
  };
  vi.mocked(f.host.inspectRecovery).mockResolvedValueOnce({
    cause: { operation: 'shader_debug.run_to', argsFingerprint: 'e'.repeat(64), code: 'worker_stuck' },
    observed: {
      source: 'daemon',
      daemon: { state: 'alive', pid: 10, start_generation: 'windows-filetime:1' },
      worker: { state: 'exited', ...worker },
      replaySession: { isLive: false, requiresRestart: true, workerExit: null },
    },
    classification: { decision: 'rebuild', reason: 'worker-exited', lost: { workers: [worker] } },
    attempts: 0,
  });
  await f.controller.prepareRecovery(1);
  await f.controller.recover();
  expect(f.receipts.at(-1)).toMatchObject({
    event: 'transition',
    lostWithProcess: {
      debugHandles: { replaySessionId: 'replay-a', invalidated: 'all' },
      experiments: [{ experimentId: 'exp-1', status: 'running', disposition: 'interrupted-by-infrastructure' }],
      replacementsAtLastVerified: { count: 1, fingerprint: '9'.repeat(64), rolledBack: false },
      workers: [worker],
      newBaselineRequired: true,
    },
  });
  expect(f.ledger.map((event) => event.kind === 'recovery_step' && [event.step, event.decision])).toEqual([
    ['classified', 'rebuild'],
    ['recovered', 'rebuild'],
  ]);
});

it('restores signed entry after failed switch with real TaskRegistry epoch verification and running direct execution', async () => {
  const f = fixture();
  const { resolver, sessionPath } = createInvestigationHarness('gpu-r1-', { sessionId: 's' });
  const taskDir = mkdtempSync(path.join(tmpdir(), 'gpu-r1-tasks-'));
  const receipts = new GpuLifecycleReceipts(resolver, () => 'fixture-key');
  const taskStore = new FileTaskStore(taskDir, {
    verifyRuntimeEpoch: async (epoch, preparation) => {
      try {
        const receipt = receipts.read('s', epoch.receipt);
        return (
          receipt.event === 'transition' &&
          receipt.sessionId === preparation.sessionId &&
          receipt.turnId === preparation.turnId &&
          receipt.previousFingerprint === epoch.previousFingerprint &&
          receipt.runtimeFingerprint === epoch.runtimeFingerprint &&
          receipt.recordedAt === epoch.recordedAt
        );
      } catch {
        return false;
      }
    },
  });
  const registry = new TaskRegistry(taskStore);
  f.host.writeReceipt = (receipt) => receipts.write(receipt);
  f.host.pendingRecord = () => receipts.pending('s', 'p');
  f.host.appendEpoch = async (epoch) => {
    await registry.appendRuntimeEpochForTurn(f.turn.turnId, f.turn.generation, epoch);
  };
  try {
    const task = await registry.createTask('Inspect primary capture');
    const directExecution = await registry.startExecution(task.id, {
      mode: 'direct',
      frozenPlanRef: `turn:${f.turn.turnId}:generation:${f.turn.generation}`,
      preparation: {
        sessionId: 's',
        turnId: f.turn.turnId,
        runtimeFingerprint: f.turn.runtimePlan!.fingerprint,
        skills: [],
        inputArtifacts: [],
        selectedTurnCount: null,
        requestsDomainCapability: true,
      },
    });
    f.turn.taskPreparation = directExecution.preparation!;

    await f.controller.initialize();
    const initialBinding = getGpuTurnBinding(f.turn.runtimePlan!);

    vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
      onStopped('context-a');
      f.setCurrent(null);
      throw new Error('GPU_OPEN_FAILED: hardware memory type incompatible');
    });
    await expect(f.controller.select('b')).rejects.toThrow('GPU_OPEN_FAILED');

    const observe = f.host.snapshot;
    let recovered = false;
    f.host.snapshot = vi.fn(async (binding, signal) => {
      if (!recovered) throw new Error('GPU_SWITCH_BINDING_CHANGED: no replay is open.');
      return observe(binding, signal);
    });
    const reopened = point('a', 42);
    reopened.native.contextId = 'context-a-recovered';
    reopened.native.leaseVersion = 2;
    reopened.native.replaySessionId = 'replay-a-recovered';
    reopened.native.captureFileId = 'file-a-recovered';
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      const pending = receipts.pending('s', 'p')!;
      recovered = true;
      f.setCurrent(reopened);
      f.rebind(reopened);
      const { event: _e, original: _o, ...base } = pending.baseline;
      receipts.write({
        ...base,
        event: 'resolved',
        operationId: 'recover-op',
        recordedAt: Date.now(),
        baseline: pending.ref,
        observed: reopened,
      });
    });

    await expect(f.controller.restore()).resolves.toMatchObject({ changed: true });
    const updatedExecution = await registry.getExecution(directExecution.id);
    expect(updatedExecution?.runtimeEpochs).toHaveLength(1);
    expect(getGpuTurnBinding(f.turn.runtimePlan!)).not.toBe(initialBinding);
    await expect(f.controller.restorationStatus()).resolves.toMatchObject({
      restored: true,
      current: { native: { contextId: 'context-a-recovered' } },
    });
    expect(
      f.controller.coversBoundReplay({
        ownerSessionId: 's',
        contextId: reopened.native.contextId,
        version: reopened.native.leaseVersion,
        runtimeContext: {
          replaySessionId: reopened.native.replaySessionId,
          captureFileId: reopened.native.captureFileId,
        },
      }),
    ).toBe(true);
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
    rmSync(taskDir, { recursive: true, force: true });
  }
});

it('quarantines the reopened lease without half-committing when recovery fails mid-flight', async () => {
  for (const failAt of ['reprepare', 'appendEpoch'] as const) {
    const f = fixture();
    await f.controller.initialize();
    const initialPlan = f.turn.runtimePlan;
    vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
      onStopped('context-a');
      f.setCurrent(null);
      throw new Error('GPU_OPEN_FAILED: hardware memory type incompatible');
    });
    await expect(f.controller.select('b')).rejects.toThrow('GPU_OPEN_FAILED');

    const reopened = point('a', 42);
    reopened.native.contextId = 'context-a-reopened';
    reopened.native.leaseVersion = 2;
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      f.setCurrent(reopened);
      f.rebind(reopened);
    });
    vi.mocked(f.host.quarantineChanged).mockImplementationOnce(() => {
      f.quarantine({ contextId: reopened.native.contextId, leaseVersion: reopened.native.leaseVersion });
    });
    if (failAt === 'reprepare') {
      vi.mocked(f.host.reprepare).mockRejectedValueOnce(new Error('GPU_REPREPARE_OWNER_INVALID'));
      await expect(f.controller.restore()).rejects.toThrow('GPU_REPREPARE_OWNER_INVALID');
    } else {
      vi.mocked(f.host.appendEpoch).mockRejectedValueOnce(new Error('TASK_EXECUTION_REQUIREMENTS: rejected'));
      await expect(f.controller.restore()).rejects.toThrow('TASK_EXECUTION_REQUIREMENTS');
      expect(f.receipts.at(-1)).toMatchObject({ event: 'failed', code: 'TASK_EXECUTION_REQUIREMENTS' });
    }
    expect(f.host.quarantineChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ native: expect.objectContaining({ contextId: 'context-a' }) }),
      expect.objectContaining({ cause: expect.any(String) }),
      true,
    );
    expect(f.turn.runtimePlan).toBe(initialPlan);
    expect(f.controller.readiness()).toEqual({
      state: 'blocked',
      code: 'GPU_CONTEXT_QUARANTINED',
      exit: 'agent-recover',
    });
  }
});

it('keeps pending baseline consistent on repeated restore calls and skips the epoch when recovery kept the binding', async () => {
  const f = fixture();
  const { resolver, sessionPath } = createInvestigationHarness('gpu-r1-repeat-', { sessionId: 's' });
  const receipts = new GpuLifecycleReceipts(resolver, () => 'fixture-key');
  f.host.writeReceipt = (receipt) => receipts.write(receipt);
  f.host.pendingRecord = () => receipts.pending('s', 'p');
  try {
    await f.controller.initialize();
    vi.mocked(f.host.open).mockImplementationOnce(async (_destination, _binding, _signal, onStopped) => {
      onStopped('context-a');
      f.setCurrent(null);
      throw new Error('GPU_OPEN_FAILED: incompatible');
    });
    await expect(f.controller.select('b')).rejects.toThrow('GPU_OPEN_FAILED');

    const reopened = point('a', 42);
    reopened.native.contextId = 'context-a-reopened';
    reopened.native.leaseVersion = 2;
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      const pending = receipts.pending('s', 'p')!;
      f.setCurrent(reopened);
      const { event: _e, original: _o, ...base } = pending.baseline;
      receipts.write({
        ...base,
        event: 'resolved',
        operationId: 'recover-op',
        recordedAt: Date.now(),
        baseline: pending.ref,
        observed: reopened,
      });
    });

    await expect(f.controller.restore()).resolves.toMatchObject({ changed: true });
    expect(f.host.reprepare).not.toHaveBeenCalled();
    expect(f.host.appendEpoch).not.toHaveBeenCalled();
    await expect(f.controller.restore()).resolves.toEqual({ changed: false });

    const pendingAfter = receipts.pending('s', 'p');
    expect(pendingAfter).not.toBeNull();
    expect(pendingAfter!.count).toBe(1);
    expect(pendingAfter!.identities.map((item) => item.contextId)).toEqual(['context-a-reopened']);

    const nextTurn = new TurnHandle({ sessionKey: 's', turnId: 't-next', generation: 2 });
    nextTurn.runtimePlan = f.turn.runtimePlan;
    const nextController = new ApprovedCaptureController({
      sessionId: 's',
      projectId: 'p',
      planUri: 'session://plans/p.md',
      planHash: 'f'.repeat(64),
      captureScope: {
        projectId: 'p',
        deviceId: 'device',
        comparisonGoal: 'compare',
        inputs: [
          { inputId: 'a', fileName: 'a.rdc', contentSha256: 'a'.repeat(64) },
          { inputId: 'b', fileName: 'b.rdc', contentSha256: 'b'.repeat(64) },
        ],
      },
      turn: nextTurn,
      host: f.host,
    });
    vi.mocked(f.host.recoverSession).mockImplementationOnce(async () => {
      const pending = receipts.pending('s', 'p')!;
      const { event: _e, original: _o, ...base } = pending.baseline;
      receipts.write({
        ...base,
        event: 'resolved',
        operationId: 'next-turn-recover',
        recordedAt: Date.now(),
        baseline: pending.ref,
        observed: reopened,
      });
    });
    await nextController.initialize();
    expect(receipts.pending('s', 'p')).toMatchObject({ count: 1, baseline: { turnId: 't-next' } });
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});

it('compares a planned input with the verified current one without moving the turn to another replay', async () => {
  const f = fixture();
  await f.controller.initialize();
  const compared = await f.controller.compare('b', { limit: 5 });
  expect(compared.inputs).toMatchObject({ left: { inputId: 'a' }, right: { inputId: 'b' } });
  expect(f.host.compare).toHaveBeenCalledWith(
    { inputId: 'a', contentSha256: 'a'.repeat(64), deviceId: 'device' },
    { inputId: 'b', contentSha256: 'b'.repeat(64), deviceId: 'device' },
    { limit: 5 },
    expect.anything(),
    {},
  );
  expect(f.host.open).not.toHaveBeenCalled();
  expect(f.turn.runtimeEpochs).toHaveLength(0);
  await expect(f.controller.compare('elsewhere', {})).rejects.toThrow('GPU_CAPTURE_NOT_APPROVED');
  f.setCurrent(null);
  await expect(f.controller.compare('b', {})).rejects.toThrow('GPU_COMPARE_NO_REPLAY');
  expect(f.host.compare).toHaveBeenCalledOnce();
});
