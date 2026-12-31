import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { readGpuHostControls } from './GpuHostControls';
import { freezeGpuTurnBinding } from './GpuTurnBindings';
import {
  clearGpuContextLeases,
  grantDelegatedLease,
  registerGpuFault,
  setGpuRuntimeContextForSession,
} from './GpuRuntimeContextRegistry';
import { setGpuInteractionLock } from './GpuOperationCoordinator';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

const scope = { sessionId: 'owner', projectId: 'project', contextId: 'context', leaseVersion: 7 };
function context(noProgressTimeoutMs = 300_000): ToolExecutionContext {
  return {
    sessionId: 'owner',
    projectId: 'project',
    workspaceRoot: '/project',
    projectRootPath: '/project',
    gpuBinding: freezeGpuTurnBinding(
      {
        enabled: true,
        command: 'private-executable',
        argsPrefix: ['private-entry'],
        workingDirectory: 'private-directory',
        env: { SECRET: 'private-secret' },
        noProgressTimeoutMs,
      },
      [],
      {
        ownerSessionId: 'owner',
        contextId: 'context',
        version: 7,
      },
    ),
  };
}
function quota() {
  return vi.spyOn(sessionArtifactResolver, 'getQuotaCapacity').mockReturnValue({
    usage: {
      diskBytes: 50,
      reservedBytes: 20,
      liveBytes: 70,
      diskToolOutputFiles: 3,
      reservedToolOutputFiles: 2,
      liveToolOutputFiles: 5,
    },
    limits: { maxFileBytes: 100, maxImageBytes: 100, maxSessionBytes: 200, maxToolOutputFiles: 10 },
    remaining: { bytes: 130, toolOutputFiles: 5 },
    isReservation: false,
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  clearGpuContextLeases();
  setGpuInteractionLock('owner', 'turn', false);
});

function protectedTurn() {
  const lease = setGpuRuntimeContextForSession(
    'owner',
    {
      contextId: 'context',
      runtimeOwner: 'gpu-agent',
      ownerLeaseId: 'owner-lease',
      backend: 'remote',
      replaySessionId: 'replay',
      captureFileId: 'capture',
      updatedAt: Date.now(),
    },
    { projectId: 'project' },
  )!;
  const execution = { ...context(), agentId: 'general', turnId: 'turn' };
  execution.gpuBinding = freezeGpuTurnBinding(execution.gpuBinding!.cli, [], lease);
  setGpuInteractionLock('owner', 'turn', true);
  return { execution, lease, scope: { ...scope, leaseVersion: lease.version } };
}

describe('GPU host controls projection', () => {
  it('reports the actual protected owning turn without claiming device-wide or native batch isolation', () => {
    quota();
    const test = protectedTurn();
    expect(readGpuHostControls(test.scope, test.execution)).toMatchObject({
      replayIsolation: {
        available: true,
        source: 'main-owned-lease-and-turn-lock',
        scope: 'gpu-agent-context',
        exclusive: true,
        sessionId: 'owner',
        projectId: 'project',
        turnId: 'turn',
        contextId: 'context',
        leaseVersion: test.lease.version,
        replaySessionId: 'replay',
        captureFileId: 'capture',
        nativeBatchLock: false,
        excludesExternalProcesses: false,
      },
    });
  });

  it.each([
    'turn',
    'capture',
    'replay',
    'lease',
    'quarantine',
    'delegated',
    'duplicate',
    'unlocked',
    'planner',
    'excluded',
  ])('does not attest exclusivity with %s state', (failure) => {
    quota();
    const test = protectedTurn();
    if (failure === 'turn') test.execution.turnId = 'foreign-turn';
    if (failure === 'planner') Object.assign(test.execution, { accessCeiling: 'read-only' });
    if (failure === 'excluded') Object.assign(test.execution, { excludeGpuLeaseTools: true });
    if (failure === 'capture' || failure === 'replay')
      test.execution.gpuBinding = freezeGpuTurnBinding(test.execution.gpuBinding!.cli, [], {
        ...test.lease,
        runtimeContext: {
          ...test.lease.runtimeContext,
          ...(failure === 'capture' ? { captureFileId: 'foreign-capture' } : { replaySessionId: 'foreign-replay' }),
        },
      });
    if (failure === 'lease') test.scope.leaseVersion += 1;
    if (failure === 'unlocked') setGpuInteractionLock('owner', 'turn', false);
    if (failure === 'quarantine')
      registerGpuFault({
        sessionId: 'owner',
        expectedVersion: test.lease.version,
        operation: 'test.run',
        nativeArgs: {},
        cause: 'native_failure',
        reason: 'uncertain',
      });
    if (failure === 'delegated')
      grantDelegatedLease({ parentSessionId: 'owner', childSessionId: 'child', ownerTurnId: 'turn' });
    if (failure === 'duplicate')
      setGpuRuntimeContextForSession('other', test.lease.runtimeContext, { projectId: 'other-project' });
    expect(readGpuHostControls(test.scope, test.execution)).toMatchObject({ replayIsolation: { available: false } });
  });
  it("attests a delegated child's exclusivity only through the root lock its granting turn holds", () => {
    quota();
    const test = protectedTurn();
    const child = grantDelegatedLease({
      parentSessionId: 'owner',
      childSessionId: 'owner::subagent::executor',
      projectId: 'project',
      ownerTurnId: 'turn',
    });
    const execution = {
      ...test.execution,
      sessionId: child.ownerSessionId,
      turnId: 'child-turn',
      agentId: 'executor',
      gpuBinding: freezeGpuTurnBinding(test.execution.gpuBinding!.cli, [], child),
    };
    const childScope = { ...test.scope, sessionId: child.ownerSessionId, leaseVersion: child.version };
    expect(readGpuHostControls(childScope, execution)).toMatchObject({
      replayIsolation: { available: true, sessionId: child.ownerSessionId, turnId: 'child-turn' },
    });
    expect(readGpuHostControls(test.scope, test.execution)).toMatchObject({ replayIsolation: { available: false } });
    setGpuInteractionLock('owner', 'turn', false);
    expect(readGpuHostControls(childScope, execution)).toMatchObject({ replayIsolation: { available: false } });
  });
  it('exposes current owner quota and the frozen no-progress patience without private CLI material', () => {
    const readQuota = quota();
    const execution = context();
    const result = readGpuHostControls(scope, execution);
    expect(readQuota).toHaveBeenCalledExactlyOnceWith('owner');
    expect(result).toMatchObject({
      available: true,
      measuredAt: expect.any(Number),
      artifactCapacity: { available: true, remaining: { bytes: 130, toolOutputFiles: 5 }, isReservation: false },
      operationBudget: {
        available: true,
        source: 'frozen-turn-cli',
        rule: 'no-progress',
        noProgressTimeoutMs: 300_000,
        scope: 'each-gpu-operation',
        wholeOperationDeadline: false,
        postOperationObservationMayInvokeCli: true,
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-|SECRET|argsPrefix|workingDirectory/);
  });

  it.each(['sessionId', 'projectId'] as const)('does not query a foreign execution scope (%s)', (field) => {
    const readQuota = quota();
    const result = readGpuHostControls(scope, { ...context(), [field]: 'foreign' });
    expect(result).toMatchObject({ available: false, reason: 'execution_scope_mismatch' });
    expect(readQuota).not.toHaveBeenCalled();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('does not invent a usable patience from %s', (value) => {
    quota();
    expect(readGpuHostControls(scope, context(value))).toMatchObject({ operationBudget: { available: false } });
  });

  it('keeps missing binding, lease drift and failed quota reads explicitly unknown', () => {
    quota().mockImplementation(() => {
      throw new Error('private-secret');
    });
    const noBinding = readGpuHostControls(scope);
    expect(noBinding).toMatchObject({
      available: false,
      artifactCapacity: { available: false },
      operationBudget: { available: false },
    });
    expect(JSON.stringify(noBinding)).not.toContain('private-secret');
    expect(readGpuHostControls({ ...scope, leaseVersion: 8 }, context())).toMatchObject({
      operationBudget: { available: false },
    });
    expect(readGpuHostControls({ ...scope, contextId: 'other-context' }, context())).toMatchObject({
      operationBudget: { available: false },
    });
  });

  it('does not advertise an enabled execution policy for a disabled frozen CLI', () => {
    quota();
    const execution = context();
    execution.gpuBinding = freezeGpuTurnBinding(
      { ...execution.gpuBinding!.cli, enabled: false },
      [],
      execution.gpuBinding!.identity,
    );
    expect(readGpuHostControls(scope, execution)).toMatchObject({ operationBudget: { available: false } });
  });
});
