/**
 * T06 contract — delegated GPU lease + ConcurrentToolScheduler invariants.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createNoneReasoningContract } from '@shared/provider-catalog/providerContracts';
import { stripGpuLeaseToolsFromAllowlist } from '@shared/constants/gpuLeaseTools';
import { executeConcurrentToolGroups } from '../../agent-runtime/agent/ConcurrentToolScheduler';
import { isConcurrencySafeSpec, partitionConsecutiveSafeGroups } from '../../agent-runtime/agent/toolConcurrency';
import { readFileTool } from '../../agent-runtime/tools/primitives/ReadFileTool';
import { createGpuTool } from '../../agent-runtime/orchestration/GpuTool';
import { RUNTIME_CONTEXT_TOOL_SPEC } from '../../agent-runtime/orchestration/TurnControlTools';
import { buildEffectiveRuntimePlan } from '../../agent-runtime/EffectiveRuntimePlan';
import { compileFixturePolicy } from '../policyFixture';
import {
  assertGpuContextLeaseOwnership,
  clearGpuContextLeases,
  getDelegatedChildSessionId,
  getGpuContextLease,
  grantDelegatedLease,
  revokeDelegatedLease,
  setGpuRuntimeContextForSession,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import type { GpuRuntimeContext } from '@shared/types/session';

function ctx(id: string): GpuRuntimeContext {
  return {
    contextId: id,
    runtimeOwner: 'local',
    ownerLeaseId: `lease:${id}`,
    backend: 'local',
    updatedAt: Date.now(),
    captureId: `cap-${id}`,
  };
}

const routeCapability = {
  providerId: 'p',
  modelId: 'm',
  toolCallingMode: 'native-structured' as const,
  reasoningVisibility: 'none' as const,
  reasoningDelivery: 'none' as const,
  reasoningContract: createNoneReasoningContract('test'),
  supportsStreaming: true,
  supportsToolResults: true,
  toolCallingEvidence: 'supported' as const,
  toolCallingUnverified: false,
  visionInputMode: 'disabled' as const,
  structuredOutputMode: 'native' as const,
};

afterEach(() => {
  clearGpuContextLeases();
});

describe('delegatedGpuLeaseContract: dual owner', () => {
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
    ).toThrow(/GPU_LEASE_DUAL_OWNER/);
    expect(getDelegatedChildSessionId('parent')).toBe('child-a');
    expect(assertGpuContextLeaseOwnership({ sessionId: 'child-b', projectId: 'p1' })).toBeNull();
  });
});

describe('delegatedGpuLeaseContract: grant without parent', () => {
  it('fail-closes when the parent has no lease', () => {
    expect(() =>
      grantDelegatedLease({
        parentSessionId: 'parent',
        childSessionId: 'child',
        ownerTurnId: 'turn-1',
      }),
    ).toThrow(/GPU_LEASE_DELEGATE_DENIED/);
    expect(getGpuContextLease('child')).toBeNull();
  });
});

describe('delegatedGpuLeaseContract: revoke on throw', () => {
  it('revokes the child lease when the child path throws', () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    const childSessionId = 'parent::subagent::boom';
    try {
      grantDelegatedLease({
        parentSessionId: 'parent',
        childSessionId,
        projectId: 'p1',
        ownerTurnId: 'turn-1',
      });
      throw new Error('child failed');
    } catch {
      revokeDelegatedLease(childSessionId);
    } finally {
      revokeDelegatedLease(childSessionId);
    }
    expect(getGpuContextLease(childSessionId)).toBeNull();
    expect(getGpuContextLease('parent')?.contextId).toBe('c1');
  });
});

describe('delegatedGpuLeaseContract: leftover work after cancel', () => {
  it('revokes the delegated lease and joins in-flight work with allSettled', async () => {
    setGpuRuntimeContextForSession('parent', ctx('c1'), { projectId: 'p1' });
    const childSessionId = 'parent::subagent::cancel';
    grantDelegatedLease({
      parentSessionId: 'parent',
      childSessionId,
      projectId: 'p1',
      ownerTurnId: 'turn-1',
    });
    const controller = new AbortController();
    let childFinished = false;
    const resultsPromise = executeConcurrentToolGroups({
      calls: [{ id: 'gpu' }, { id: 'read' }],
      isSafe: () => true,
      reserve: () => ({ ok: true }),
      executeOne: async (call) => {
        if (call.id === 'gpu') {
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 15));
          childFinished = true;
          revokeDelegatedLease(childSessionId);
          return { id: call.id, text: 'done' };
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { id: call.id, text: 'done' };
      },
      createBudgetFailure: (call, _index, { limit }) => ({ id: call.id, text: limit, isError: true }),
      createNotStarted: (call, _index, reason) => ({ id: call.id, text: reason, isError: true }),
      signal: controller.signal,
    });
    const results = await resultsPromise;
    expect(childFinished).toBe(true);
    expect(results.map((entry) => entry.id)).toEqual(['gpu', 'read']);
    expect(getGpuContextLease(childSessionId)).toBeNull();
    expect(getDelegatedChildSessionId('parent')).toBeNull();
  });
});

describe('delegatedGpuLeaseContract: over-budget dispatch', () => {
  it('does not start any call in a group when reservation fails', async () => {
    const started: string[] = [];
    const results = await executeConcurrentToolGroups({
      calls: [{ id: 'a' }, { id: 'b' }],
      isSafe: () => true,
      reserve: () => ({ ok: false, limit: 'maxToolCalls', reason: 'maxToolCalls: none left.' }),
      executeOne: async (call) => {
        started.push(call.id);
        return { id: call.id, text: 'ran' };
      },
      createBudgetFailure: (call, _index, { limit }) => ({ id: call.id, text: limit, isError: true }),
      createNotStarted: (call, _index, reason) => ({ id: call.id, text: reason, isError: true }),
    });
    expect(started).toEqual([]);
    expect(results.every((entry) => entry.text === 'maxToolCalls')).toBe(true);
  });
});

describe('delegatedGpuLeaseContract: stable order', () => {
  it('returns results in callIndex order after a consecutive safe group', async () => {
    const results = await executeConcurrentToolGroups({
      calls: [{ id: 'second' }, { id: 'first' }],
      isSafe: () => true,
      reserve: () => ({ ok: true }),
      executeOne: async (call) => {
        if (call.id === 'second') {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { id: call.id, text: call.id };
      },
      createBudgetFailure: (call, _index, { limit }) => ({ id: call.id, text: limit, isError: true }),
      createNotStarted: (call, _index, reason) => ({ id: call.id, text: reason, isError: true }),
    });
    expect(results.map((entry) => entry.id)).toEqual(['second', 'first']);
    expect(
      partitionConsecutiveSafeGroups([
        isConcurrencySafeSpec(readFileTool.spec),
        isConcurrencySafeSpec(RUNTIME_CONTEXT_TOOL_SPEC),
        isConcurrencySafeSpec(
          createGpuTool('child', 'project', {
            access: 'observe',
            operations: 'observe',
            discovery: 'observe',
            actions: ['preview_status'],
          }).spec,
        ),
      ]),
    ).toEqual([
      { callIndexes: [0, 1], parallel: true },
      { callIndexes: [2], parallel: false },
    ]);
  });
});

describe('delegatedGpuLeaseContract: offline child allowlist', () => {
  it('omits the GPU lease payload tools but keeps generic runtime_context', () => {
    const stripped = stripGpuLeaseToolsFromAllowlist(['read_file', 'runtime_context', 'gpu', 'shell']);
    expect(stripped).toEqual(['read_file', 'runtime_context', 'shell']);
    const plan = buildEffectiveRuntimePlan({
      agentId: 'general',
      projectRootPath: 'D:/Project',
      profile: { skills: [] },
      toolAllowlist: ['read_file', 'runtime_context', 'gpu', 'shell'],
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
      routeCapability,
      requestPlan: { executionIdentity: { fingerprint: 'offline-child' } },
      promptPlan: { systemPrompt: 'system' },
      policy: compileFixturePolicy({ deniedTools: [], limits: { maxTurns: 3 } }),
      skillIntersection: ['read_file', 'runtime_context'],
      visibleToolNames: ['read_file', 'runtime_context', 'shell'],
      excludeGpuLeaseTools: true,
    });
    expect(plan.toolAllowlist).toContain('runtime_context');
    expect(plan.toolAllowlist).not.toContain('gpu_context');
    expect(plan.toolAllowlist).not.toContain('gpu');
    expect(plan.toolAllowlist).toContain('shell');
    expect(plan.excludeGpuLeaseTools).toBe(true);
  });
});
