import { describe, it, expect, beforeEach } from 'vitest';
import { AppError } from '@shared/errors/appError';
import {
  setGpuRuntimeContextForSession,
  getGpuContextLease,
  assertGpuContextLeaseOwnership,
  clearGpuContextLeases,
  getMostRecentGpuContextLease,
  listGpuContextLeaseSessionIds,
  grantDelegatedLease,
  revokeDelegatedLease,
  getDelegatedChildSessionId,
  GPU_LEASE_DELEGATE_DENIED,
  GPU_LEASE_DUAL_OWNER,
  registerGpuFault,
} from './GpuRuntimeContextRegistry';
import { GpuNativeFailure } from './GpuNativeProtocol';
import { gpuDigest } from './GpuOperationCatalog';
import { registerGpuReplayFailure } from './GpuReplayFailure';
import type { GpuRuntimeContext } from '@shared/types/session';

function ctx(id: string, extras?: Partial<GpuRuntimeContext>): GpuRuntimeContext {
  return {
    contextId: id,
    runtimeOwner: 'local',
    ownerLeaseId: `lease:${id}`,
    backend: 'local',
    updatedAt: Date.now(),
    captureId: extras?.captureId ?? `cap-${id}`,
    ...extras,
  };
}

describe('GpuRuntimeContextRegistry leases', () => {
  beforeEach(() => {
    clearGpuContextLeases();
  });

  it('stores independent leases per session', () => {
    setGpuRuntimeContextForSession('s1', ctx('c1'), { projectId: 'p1' });
    setGpuRuntimeContextForSession('s2', ctx('c2'), { projectId: 'p2' });
    expect(getGpuContextLease('s1')?.contextId).toBe('c1');
    expect(getGpuContextLease('s2')?.contextId).toBe('c2');
    expect(getGpuContextLease('s1')?.ownerProjectId).toBe('p1');
  });

  it('assert ownership fail-closed without session', () => {
    setGpuRuntimeContextForSession('s1', ctx('c1'));
    expect(assertGpuContextLeaseOwnership({})).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 'other' })).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 's1', contextId: 'wrong' })).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 's1', contextId: 'c1' })?.contextId).toBe('c1');
    setGpuRuntimeContextForSession('scoped', ctx('scoped'), { projectId: 'project-a' });
    expect(assertGpuContextLeaseOwnership({ sessionId: 'scoped', projectId: 'project-b' })).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 'scoped', projectId: 'project-a' })?.contextId).toBe('scoped');
  });

  it('bumps version on update', () => {
    const a = setGpuRuntimeContextForSession('s1', ctx('c1'));
    const b = setGpuRuntimeContextForSession('s1', ctx('c1', { captureId: 'cap-2' }));
    expect(b!.version).toBeGreaterThan(a!.version);
    expect(getMostRecentGpuContextLease()?.contextId).toBe('c1');
  });

  it('fail-closes empty sessionId without writing a lease', () => {
    expect(setGpuRuntimeContextForSession('', ctx('c1'))).toBeNull();
    expect(setGpuRuntimeContextForSession('   ', ctx('c2'))).toBeNull();
    expect(listGpuContextLeaseSessionIds()).toEqual([]);
    expect(getMostRecentGpuContextLease()).toBeNull();
  });

  it('returns the most recently updated lease for UI summary', async () => {
    setGpuRuntimeContextForSession('s1', ctx('c1'));
    await new Promise((resolve) => setTimeout(resolve, 2));
    setGpuRuntimeContextForSession('s2', ctx('c2'));
    expect(getMostRecentGpuContextLease()?.contextId).toBe('c2');
    expect(listGpuContextLeaseSessionIds().sort()).toEqual(['s1', 's2']);
  });
});

describe('GpuRuntimeContextRegistry delegated leases', () => {
  beforeEach(() => {
    clearGpuContextLeases();
  });

  it('grants a child copy with delegatedFrom and leaves the parent unchanged', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1', { captureId: 'cap-live' }), { projectId: 'p1' });
    const child = grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'parent::subagent::child-1',
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    expect(child.delegatedFrom).toBe('parent');
    expect(child.ownerSessionId).toBe('parent::subagent::child-1');
    expect(child.ownerTurnId).toBe('turn-1');
    expect(child.runtimeContext.captureId).toBe('cap-live');
    expect(
      assertGpuContextLeaseOwnership({
        sessionId: 'parent::subagent::child-1',
        projectId: 'p1',
      })?.contextId,
    ).toBe('c1');
    expect(getGpuContextLease('parent')?.delegatedFrom).toBeUndefined();
    expect(getGpuContextLease('parent')?.ownerSessionId).toBe('parent');
  });

  it('fail-closes grant without a parent lease', () => {
    expect(() =>
      grantDelegatedLease({
        parentSessionId: 'missing',
        childSessionId: 'child',
        ownerTurnId: 'turn-1',
      }),
    ).toThrow(new RegExp(`${GPU_LEASE_DELEGATE_DENIED}.*open one in the Capture panel`));
    expect(getGpuContextLease('child')).toBeNull();
  });

  it('rejects a second live delegated child for the same parent', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'child-a',
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    expect(() =>
      grantDelegatedLease({
        parentSessionId: 'parent',
        childSessionId: 'child-b',
        projectId: 'p1',
        ownerTurnId: 'turn-1',
      }),
    ).toThrow(new RegExp(GPU_LEASE_DUAL_OWNER));
    expect(getDelegatedChildSessionId('parent')).toBe('child-a');
    expect(getGpuContextLease('child-b')).toBeNull();
  });

  it('does not let a delegated child grant a grandchild', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'child',
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    expect(() =>
      grantDelegatedLease({
        parentSessionId: 'child',
        childSessionId: 'grandchild',
        projectId: 'p1',
        ownerTurnId: 'turn-2',
      }),
    ).toThrow(/not independently transferable/);
    expect(getGpuContextLease('grandchild')).toBeNull();
  });

  it('revokes only the child lease', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'child',
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    expect(revokeDelegatedLease('child', { operationStopped: true })).toBe(true);
    expect(getGpuContextLease('child')).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 'child', projectId: 'p1' })).toBeNull();
    expect(getGpuContextLease('parent')?.contextId).toBe('c1');
    expect(getDelegatedChildSessionId('parent')).toBeNull();
  });

  it('allows a later grant after revoke', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'child-a',
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    revokeDelegatedLease('child-a', { operationStopped: true });
    const next = grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId: 'child-b',
      projectId: 'p1',
      ownerTurnId: 'turn-2',
    });
    expect(next.ownerSessionId).toBe('child-b');
    expect(getDelegatedChildSessionId('parent')).toBe('child-b');
  });

  it('does not fall back to the parent when asserting a child without a grant', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    expect(
      assertGpuContextLeaseOwnership({
        sessionId: 'parent::subagent::offline',
        projectId: 'p1',
      }),
    ).toBeNull();
  });
});

describe('exclusive delegated control and uncertain release', () => {
  beforeEach(clearGpuContextLeases);
  it('suspends parent operations and rebinding throughout the delegated interval', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'));
    grantDelegatedLease({ parentSessionId: 'parent', childSessionId: 'child', ownerTurnId: 't' });
    expect(assertGpuContextLeaseOwnership({ sessionId: 'parent' })).toBeNull();
    expect(assertGpuContextLeaseOwnership({ sessionId: 'child' })).not.toBeNull();
    expect(() => setGpuRuntimeContextForSession('parent', ctx('c2'))).toThrow(/join/);
    revokeDelegatedLease('child', { operationStopped: true });
    expect(assertGpuContextLeaseOwnership({ sessionId: 'parent' })).not.toBeNull();
  });
  it('does not return usable parent control when child exit is unconfirmed', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'));
    grantDelegatedLease({ parentSessionId: 'parent', childSessionId: 'child', ownerTurnId: 't' });
    revokeDelegatedLease('child', { operationStopped: false });
    expect(assertGpuContextLeaseOwnership({ sessionId: 'parent' })).toBeNull();
    expect(() => grantDelegatedLease({ parentSessionId: 'parent', childSessionId: 'next', ownerTurnId: 't2' })).toThrow(
      /recovery/,
    );
  });
  it('late failed calls cannot quarantine a rebound identity', () => {
    const old = setGpuRuntimeContextForSession('s', ctx('c1'))!;
    const current = setGpuRuntimeContextForSession('s', ctx('c2'))!;
    registerGpuFault({
      sessionId: 's',
      expectedVersion: old.version,
      operation: 'test.run',
      nativeArgs: {},
      cause: 'native_failure',
      reason: 'late timeout',
    });
    expect(assertGpuContextLeaseOwnership({ sessionId: 's' })?.version).toBe(current.version);
  });
});

describe('unified GPU fault registration', () => {
  const native = (code: string, effectsNotAttempted = false) =>
    new GpuNativeFailure(`GPU_CLI_FAILED: ${code}`, 'resource.list', effectsNotAttempted, {
      code,
      category: effectsNotAttempted ? 'validation' : 'runtime',
      exitCode: 1,
    });
  const nativeArgs = { session_id: 'replay', resource_id: 'ResourceId::7' };
  beforeEach(() => clearGpuContextLeases());

  it.each([
    ['a stuck worker', native('worker_stuck'), 'worker_stuck'],
    ['a fatal controller', native('replay_fatal_error'), 'replay_fatal_error'],
    ['a lost daemon', native('daemon_lost'), 'daemon_lost'],
    ['a cancelled request', native('operation_cancelled'), 'operation_cancelled'],
    ['a malformed CLI result', new AppError('GPU_CLI_PROTOCOL', 'expected a JSON object.'), 'GPU_CLI_PROTOCOL'],
    ['a CLI exit without a result', new AppError('GPU_CLI_FAILED', 'exited 1'), 'GPU_CLI_FAILED'],
    [
      'a silent CLI',
      new AppError('GPU_DAEMON_UNRESPONSIVE', 'gap', { params: { operation: 'x.run', seconds: 21 } }),
      'GPU_DAEMON_UNRESPONSIVE',
    ],
    ['a rejection proven free of effects', native('resource_not_found', true), null],
    ['an Agent check of a valid result', new AppError('GPU_OBSERVATION_METADATA_INVALID'), null],
    ['an ordinary error', new Error('unrelated'), null],
  ])('registers %s on the owning lease only when its outcome is unknown', (_case, error, cause) => {
    const lease = setGpuRuntimeContextForSession('s', ctx('owned'))!;
    const projected = registerGpuReplayFailure(lease, error, 'resource.list', nativeArgs);
    const after = getGpuContextLease('s')!;
    if (cause === null) {
      expect(projected).toBeNull();
      expect(after.quarantineReason).toBeUndefined();
      return;
    }
    expect(projected).toMatchObject({ code: cause, retry: 'close' });
    expect(after.quarantineReason).toEqual(expect.any(String));
    expect(after.quarantineCause).toEqual({
      operation: 'resource.list',
      argsFingerprint: gpuDigest(nativeArgs),
      code: cause,
    });
  });

  it('keeps the first cause, ignores a newer binding and carries a delegated fault to its parent', () => {
    const parent = setGpuRuntimeContextForSession('parent', ctx('owned'))!;
    const fault = { operation: 'event.set_active', nativeArgs: { event_id: 3 }, reason: 'uncertain' };
    registerGpuFault({ ...fault, sessionId: 'parent', expectedVersion: parent.version + 1, cause: 'late' });
    expect(getGpuContextLease('parent')?.quarantineReason).toBeUndefined();
    registerGpuFault({ ...fault, sessionId: 'parent', expectedVersion: parent.version, cause: 'worker_lost' });
    registerGpuFault({ ...fault, sessionId: 'parent', expectedVersion: parent.version, cause: 'cleanup_failed' });
    expect(getGpuContextLease('parent')?.quarantineCause?.code).toBe('worker_lost');

    clearGpuContextLeases();
    setGpuRuntimeContextForSession('parent', ctx('owned'));
    grantDelegatedLease({ parentSessionId: 'parent', childSessionId: 'child', ownerTurnId: 'turn' });
    revokeDelegatedLease('child', { operationStopped: false });
    expect(getGpuContextLease('parent')).toMatchObject({
      quarantineReason: expect.stringContaining('not confirmed'),
      quarantineCause: { operation: 'gpu.delegation', code: 'GPU_RECOVERY_CHILD_EXIT_UNCONFIRMED' },
    });
  });
});
