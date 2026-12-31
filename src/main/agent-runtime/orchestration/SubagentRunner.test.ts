import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AgentToolApprovalRequestService } from '../permissions/AgentToolApprovalRequestService';

import { TaskRegistry, type TaskRecord } from '../tasks';
import { createSessionTaskStore } from '../tasks/sessionTaskStore';
import { projectWorkspaceStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { delegationTraceStore } from '../workTrace/DelegationTraceStore';
import { agentManifestService } from '../../settings/agent-manifests/AgentManifestService';
import {
  assertGpuContextLeaseOwnership,
  clearGpuContextLeases,
  getGpuContextLease,
  setGpuRuntimeContextForSession,
} from '../../gpu-tool/GpuRuntimeContextRegistry';
import { wireSubagentRunner } from '../../testing/subagentRunnerDoubles';
import { DelegationConfigurationError } from './DelegationConfigurationError';
import {
  createSubagentBudgetState,
  createPolicyBudgetState,
  reserveDispatchBudget,
  type TurnHandle,
} from './TurnCoordinator';
import type { AgentProfileTurnOptions } from './orchestratorTypes';
import type { DelegationCapsule } from './delegationCapsule';
import type { GpuRuntimeContext } from '@shared/types/session';

vi.mock('electron', () => ({
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  app: {
    getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    providerConnections: { get: () => undefined, list: () => [] },
    agentDefinitions: () => [],
  },
}));
vi.mock('../../settings/agent-manifests/AgentManifestService', () => ({
  agentManifestService: {
    getEffectiveProfiles: () => [
      {
        id: 'executor',
        enabled: true,
        instructions: 'Use the lease',
        tools: ['gpu'],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: [],
        compiledRoute: { agentId: 'executor', providerId: 'openai', modelId: 'gpt-5.6-sol' },
      },
      {
        id: 'ask',
        enabled: true,
        instructions: 'Ask profile instructions',
        tools: ['shell'],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: ['general'],
        reasoningLevel: 'low',
        compiledRoute: { agentId: 'ask', providerId: 'openai', modelId: 'gpt-5.6-sol' },
      },
      {
        id: 'debugger',
        enabled: true,
        instructions: 'Debugger profile instructions',
        tools: [],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: ['general'],
        compiledRoute: { agentId: 'debugger', providerId: 'openai', modelId: 'gpt-5.6-sol' },
      },
      {
        id: 'analyzer',
        enabled: true,
        instructions: 'Analyzer profile instructions',
        tools: [],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: ['general'],
        completionContract: 'investigation-report',
        compiledRoute: { agentId: 'analyzer', providerId: 'openai', modelId: 'gpt-5.6-sol' },
      },
      {
        id: 'general',
        enabled: true,
        instructions: 'General profile instructions',
        tools: [],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: ['debugger'],
        compiledRoute: { agentId: 'general', providerId: 'openai', modelId: 'gpt-5.6-sol' },
      },
    ],
  },
}));
vi.mock('../../settings/provider-catalog/EffectiveModelResolver', () => ({
  resolveEffectiveModel: (providerId: string, modelId: string) => {
    if (providerId === 'openai' && modelId === 'gpt-5.6-sol') {
      return {
        providerId,
        modelId,
        enabled: true,
        availability: 'available',
        selection: { pickerVisibility: 'primary' },
      };
    }
    return null;
  },
}));
/** The live turn a `subagent` tool call runs inside: its frozen plan carries delegates and ceiling. */
const delegatingTurn = (): TurnHandle =>
  ({
    runtimePlan: { profileDelegates: [], accessCeiling: 'full' },
    registerProducer: () => () => undefined,
    subagentBudget: createSubagentBudgetState(),
    generation: 1,
    signal: new AbortController().signal,
    policyBudget: createPolicyBudgetState(),
    isLive: () => true,
  }) as unknown as TurnHandle;

function testCapsule(overrides: Partial<DelegationCapsule> = {}): DelegationCapsule {
  return {
    goal: 'Inspect the capture',
    task: 'inspect',
    acceptedFacts: [{ statement: 'Frame presents a triangle', sourceRefs: [], qualification: 'caller observation' }],
    negativePaths: [
      {
        path: 'shader mutation',
        reason: 'read-only task',
        applicableWhen: 'current scope',
        recheckWhen: 'explicit new authorization',
      },
    ],
    scope: 'bounded read-only inspection',
    hypotheses: [],
    challengeRefs: [],
    stopConditions: [],
    requiredSkillIds: [],
    inputArtifactRefs: [],
    outputRequirements: 'Return a short evidence summary',
    budget: { maxToolCalls: 8, maxWallTimeMs: 60_000 },

    ...overrides,
  };
}

describe('SubagentRunner', () => {
  it.each(['prepared', 'missing-method', 'missing-proof'])(
    'settles constrained work only with actual child preparation (%s)',
    async (state) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-subagent-preparation-'));
      const originalUserData = process.env.GPU_AGENT_USER_DATA;
      process.env.GPU_AGENT_USER_DATA = root;
      try {
        const projectRoot = path.join(root, 'project');
        fs.mkdirSync(projectRoot);
        const project = await projectWorkspaceStore.createProject(projectRoot);
        const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
        const registry = new TaskRegistry(createSessionTaskStore(sessionId));
        const task = await registry.createTask('Isolated analysis', {
          completionRequirements: [{ key: 'analysis', kind: 'text' }],
          executionRequirements: { mode: 'subagent', requiredSkillIds: ['analysis-method'], independentOfTaskIds: [] },
        });
        const sendProfileMessage = vi.fn(
          async (_agent: string, _content: string, options?: AgentProfileTurnOptions) => {
            expect(options?.preloadSkillIds).toEqual(['analysis-method']);
            if (state !== 'missing-proof')
              await options?.onTaskPreparation?.({
                sessionId: options.sessionId!,
                turnId: 'child-turn',
                runtimeFingerprint: 'a'.repeat(24),
                capsuleHash: createHash('sha256').update(JSON.stringify(options.frozenDelegationCapsule)).digest('hex'),
                skills: state === 'prepared' ? [{ id: 'analysis-method', hash: 'b'.repeat(64) }] : [],
                selectedTurnCount: 0,
                inputArtifacts: [],
                requestsDomainCapability: false,
              });
            options?.onTerminalContext?.({
              messages: [],
              status: 'complete',
              selectedTurnCount: 0,
              filteredArtifactCount: 0,
              executionIdentity: {} as never,
              completionDeclaration: {
                disposition: 'completed',
                evidenceRefs: [],
                result: {
                  summary: 'Read bounded inputs.',
                  outputs: { analysis: 'Findings, source ranges and limitations.' },
                  counterevidence: [],
                  unresolved: [],
                  scope: 'offline analysis',
                  sideEffects: [],
                  recoveryState: [],
                },
              },
            });
            return 'Findings, source ranges and limitations.';
          },
        );
        const runner = wireSubagentRunner({
          sendProfileMessage,
          systemPromptForAgent: () => 'profile',
          getActiveTurn: () => delegatingTurn(),
        });
        const [tool] = runner.createSubagentTools('general', sessionId);
        const promise = tool.execute('analysis-call', {
          ...testCapsule({ requiredSkillIds: ['analysis-method'] }),
          taskId: task.id,
          profile: 'general',
        } as never);
        const toolResult = await promise;
        if (state === 'missing-proof') {
          // The parent is told what the Task was actually settled with.
          expect(toolResult.isError).toBe(true);
          expect(JSON.stringify(toolResult.content)).toContain('partial');
        } else expect(toolResult.isError === true).toBe(state !== 'prepared');
        const settled = { prepared: 'completed', 'missing-proof': 'partial' } as Record<string, string>;
        expect((await registry.getTask(task.id))?.status).toBe(settled[state] ?? 'blocked');
        const execution = (await registry.listExecutions(task.id))[0];
        if (state === 'missing-proof')
          expect(execution.result).toMatchObject({
            disposition: 'partial',
            summary: expect.stringContaining('Settled partial by the runtime'),
            missingRequirements: [expect.stringContaining('preparation proof')],
            outputs: { analysis: 'Findings, source ranges and limitations.' },
          });
        if (state === 'prepared')
          expect(execution.preparation?.skills).toEqual([{ id: 'analysis-method', hash: 'b'.repeat(64) }]);
        expect(sendProfileMessage).toHaveBeenCalledOnce();
      } finally {
        if (originalUserData === undefined) delete process.env.GPU_AGENT_USER_DATA;
        else process.env.GPU_AGENT_USER_DATA = originalUserData;
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('runSubagent completes and forwards tool/assistant events', async () => {
    const parentEvents: Array<{ type: string }> = [];
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) => {
        options?.onEvent?.({
          id: 'e1',
          type: 'assistant.delta',
          timestamp: Date.now(),
          sessionId: 's',
          agentId: 'ask',
          payload: {
            text: 'partial',
            providerOutputRef: { protocol: 'test', providerBlockKey: 'text:0', contentIndex: 0 },
          },
        });
        options?.onEvent?.({
          id: 'e2',
          type: 'tool.started',
          timestamp: Date.now(),
          sessionId: 's',
          agentId: 'ask',
          payload: { toolCallId: 't1', toolName: 'grep', args: {} },
        });
        options?.onEvent?.({
          id: 'e3',
          type: 'tool.completed',
          timestamp: Date.now(),
          sessionId: 's',
          agentId: 'ask',
          payload: {
            toolCallId: 't1',
            toolName: 'grep',
            result: { ok: true, duration_ms: 1 },
          },
        });
        return 'final answer';
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });

    const parentTurn = {
      subagentBudget: createSubagentBudgetState(),
      signal: new AbortController().signal,
      policyBudget: createPolicyBudgetState(),
      generation: 1,
      isLive: () => true,
      registerProducer: () => () => undefined,
      eventSink: { sessionId: 'parent', onEvent: () => undefined },
    } as unknown as TurnHandle;

    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'ask',
      capsule: testCapsule(),
      parentSessionId: 'parent',
      parentOnEvent: (event) => parentEvents.push({ type: event.type }),
      parentTurn,
    });

    expect(result.status).toBe('complete');
    expect(result.text).toBe('final answer');
    expect(parentEvents).toEqual([]);
  });

  it("runs a child with the stricter of its own and the delegating turn's access ceiling", async () => {
    const launched: Array<string | undefined> = [];
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_profile, _content, options) => {
        launched.push(options?.effectiveProfile?.accessCeiling);
        return 'done';
      },
      systemPromptForAgent: () => 'stable',
      getActiveTurn: () => null,
    });
    // `ask` declares no ceiling (full) and lists shell; a read-only parent must not hand it either.
    await runner.runSubagent({
      parentAgentId: 'general',
      parentAccessCeiling: 'read-only',
      parentSessionId: 'ceiling-parent',
      parentToolCallId: 'narrow',
      targetProfile: 'ask',
      capsule: testCapsule(),
    });
    await runner.runSubagent({
      parentAgentId: 'general',
      parentAccessCeiling: 'full',
      parentSessionId: 'ceiling-parent',
      parentToolCallId: 'keep',
      targetProfile: 'ask',
      capsule: testCapsule(),
    });
    expect(launched).toEqual(['read-only', 'full']);
  });

  it('refuses to delegate from a turn without a frozen runtime plan', async () => {
    const sendProfileMessage = vi.fn(async () => 'should-not-run');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () =>
        ({ runtimePlan: null, eventSink: { sessionId: 'sess-1', onEvent: () => undefined } }) as unknown as TurnHandle,
    });
    const [tool] = runner.createSubagentTools('general', 'sess-1');
    await expect(
      tool.execute('tc-no-plan', testCapsule({ task: 'do work' }) as unknown as Record<string, unknown>),
    ).rejects.toThrow(/SUBAGENT_PARENT_PLAN_REQUIRED/);
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });

  it('passes authoritative Task output keys to the isolated child without parent history', async () => {
    const getTask = vi.spyOn(TaskRegistry.prototype, 'getTask').mockResolvedValue({
      id: 'owned',
      completionRequirements: [
        { key: 'analysis', kind: 'text' },
        { key: 'limitations', kind: 'text' },
      ],
    } as TaskRecord);
    let request = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_profile, content) => {
        request = content;
        return 'done';
      },
      systemPromptForAgent: () => 'stable',
      getActiveTurn: () => null,
    });
    try {
      const result = await runner.runSubagent({
        parentAgentId: 'general',
        parentAccessCeiling: 'full',
        parentSessionId: 'task-contract-parent',
        parentToolCallId: 'call',
        taskId: 'owned',
        targetProfile: 'general',
        capsule: testCapsule(),
      });
      expect(result.status).toBe('complete');
      expect(getTask).toHaveBeenCalledWith('owned');
      expect(request).toContain(
        '"completionRequirements":[{"key":"analysis","kind":"text"},{"key":"limitations","kind":"text"}]',
      );
      expect(request).toContain('Delegated task capsule');
    } finally {
      getTask.mockRestore();
    }
  });

  it('runSubagent marks cancelled when parent already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => 'should-not-run',
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'ask',
      capsule: testCapsule(),
      signal: controller.signal,
    });
    expect(result.status).toBe('cancelled');
  });

  it('runSubagent marks failed on throw', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => {
        throw new Error('boom');
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'ask',
      capsule: testCapsule(),
    });
    expect(result.status).toBe('failed');
    expect(result.text).toBe('boom');
  });

  it('reports the child wall deadline instead of a provider stream abort', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) =>
        new Promise<string>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('EventStream aborted')), { once: true });
        }),
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'deadline-tool',
      targetProfile: 'ask',
      capsule: testCapsule({ budget: { maxToolCalls: 8, maxWallTimeMs: 10 } }),
    });
    expect(result.status).toBe('cancelled');
    expect(result.text).toBe('POLICY_LIMIT_EXCEEDED: maxWallTimeMs');
  });

  it('settles a Task-owned wall timeout as a blocked budget result', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-subagent-wall-timeout-'));
    const originalUserData = process.env.GPU_AGENT_USER_DATA;
    process.env.GPU_AGENT_USER_DATA = root;
    try {
      await projectWorkspaceStore.initializeWorkspace();
      const projectRoot = path.join(root, 'project');
      fs.mkdirSync(projectRoot);
      const project = await projectWorkspaceStore.createProject(projectRoot);
      const sessionId = sessionRecordStore.createSession(project.projectId).sessionId;
      const registry = new TaskRegistry(createSessionTaskStore(sessionId));
      const task = await registry.createTask('Timed review');
      const runner = wireSubagentRunner({
        sendProfileMessage: async (_agentId, _content, options) =>
          new Promise<string>((_resolve, reject) => {
            if (options?.signal?.aborted) {
              reject(new Error('EventStream aborted'));
              return;
            }
            options?.signal?.addEventListener('abort', () => reject(new Error('EventStream aborted')), { once: true });
          }),
        systemPromptForAgent: () => 'profile',
        getActiveTurn: () => delegatingTurn(),
      });
      const [tool] = runner.createSubagentTools('general', sessionId);
      const result = await tool.execute('deadline-call', {
        ...testCapsule({ budget: { maxToolCalls: 8, maxWallTimeMs: 100 } }),
        taskId: task.id,
        profile: 'general',
      } as unknown as Record<string, unknown>);
      expect(result.details).toMatchObject({ code: 'POLICY_LIMIT_EXCEEDED' });
      const [execution] = await registry.listExecutions(task.id);
      expect(execution).toMatchObject({
        status: 'blocked',
        result: { disposition: 'blocked', error: 'POLICY_LIMIT_EXCEEDED: maxWallTimeMs' },
      });
      expect(await registry.getTask(task.id)).toMatchObject({ status: 'blocked' });
    } finally {
      if (originalUserData === undefined) delete process.env.GPU_AGENT_USER_DATA;
      else process.env.GPU_AGENT_USER_DATA = originalUserData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts the active-child wall clock on first delegation and leaves PolicyBudgetState as tool counter', async () => {
    const parentBudget = createSubagentBudgetState();
    parentBudget.wallStartedAt = Date.now() - parentBudget.budget.maxAggregateWallMs - 1;
    const beforeFirstChild = Date.now();
    const policyBudget = createPolicyBudgetState();
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) => {
        options?.onEvent?.({
          id: 'e1',
          type: 'tool.started',
          timestamp: Date.now(),
          sessionId: 's',
          agentId: 'ask',
          payload: { toolCallId: 'same', toolName: 'grep', args: {} },
        });
        options?.onEvent?.({
          id: 'e2',
          type: 'tool.completed',
          timestamp: Date.now(),
          sessionId: 's',
          agentId: 'ask',
          payload: { toolCallId: 'same', toolName: 'grep', result: { ok: true, duration_ms: 1 } },
        });
        return 'ok';
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const parentTurn = {
      subagentBudget: parentBudget,
      signal: new AbortController().signal,
      policyBudget,
      generation: 1,
      isLive: () => true,
      registerProducer: () => () => undefined,
      eventSink: { sessionId: 'parent', onEvent: () => undefined },
    } as unknown as TurnHandle;
    await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'ask',
      capsule: testCapsule(),
      parentSessionId: 'parent',
      parentTurn,
    });
    expect(parentBudget.aggregateToolCalls).toBe(0);
    expect(policyBudget.subagents).toBe(1);
    expect(parentBudget.childrenSpawned).toBe(1);
    expect(parentBudget.wallStartedAt).toBeGreaterThanOrEqual(beforeFirstChild);
  });

  it('createSubagentTools executes a self run when frozen delegates are empty', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => 'child done',
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => delegatingTurn(),
    });
    const [tool] = runner.createSubagentTools('debugger', 'sess-1');
    expect(tool.name).toBe('subagent');
    const result = await tool.execute('tc-1', testCapsule({ task: 'do work' }) as unknown as Record<string, unknown>);
    expect(result.details).toMatchObject({ profile: 'debugger', status: 'complete' });
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Subagent result persistence failed'),
    });
    expect((result.content[0] as { text: string }).text).not.toContain('child done');
  });

  it('uses the canonical subagent tool to start a Task-owned background execution', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => 'unused',
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => delegatingTurn(),
    });
    const start = vi.fn(async () => ({ id: 'execution-1', generation: 3 }) as never);
    runner.setBackgroundStarter(start);
    const [tool] = runner.createSubagentTools('debugger', 'sess-1');
    const result = await tool.execute('tc-bg', {
      ...testCapsule({ task: 'explore' }),
      taskId: 'task-1',
      mode: 'background',
    } as unknown as Record<string, unknown>);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1', taskId: 'task-1' }));
    expect(result.details).toMatchObject({ executionId: 'execution-1', generation: 3, status: 'running' });
  });

  it("hands the root's own human-message source to foreground and background children", async () => {
    const reviewUserMessages = () => ['Why is the hair white?'];
    const received: unknown[] = [];
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) => {
        received.push(options?.reviewUserMessages);
        return 'done';
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => Object.assign(delegatingTurn(), { reviewUserMessages }),
    });
    const start = vi.fn(async () => ({ id: 'execution-1', generation: 1 }) as never);
    runner.setBackgroundStarter(start);
    const [tool] = runner.createSubagentTools('debugger', 'sess-1');
    await tool.execute('tc-fg', testCapsule({ task: 'explore' }) as unknown as Record<string, unknown>);
    await tool.execute('tc-bg', {
      ...testCapsule({ task: 'explore' }),
      taskId: 'task-1',
      mode: 'background',
    } as unknown as Record<string, unknown>);
    expect(received).toEqual([reviewUserMessages]);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ reviewUserMessages }));
  });

  it('runs a Task-owned child with a fresh local Capsule ledger after parent consumption', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-subagent-local-budget-'));
    const originalUserData = process.env.GPU_AGENT_USER_DATA;
    process.env.GPU_AGENT_USER_DATA = root;
    try {
      const sessionId = 'spent-parent-budget';
      const registry = new TaskRegistry(createSessionTaskStore(sessionId));
      const task = await registry.createTask('Independent review', {
        completionRequirements: [{ key: 'skeptic_review_result', kind: 'text' }],
      });
      const parentPolicy = createPolicyBudgetState({
        maxToolCalls: 1000,
        maxSubagents: 12,
        maxChildDepth: 2,
        maxWallTimeMs: 60_000,
      });
      parentPolicy.toolCalls = 800;
      parentPolicy.subagents = 10;
      const sendProfileMessage = vi.fn(
        async (
          _agent: string,
          _content: string,
          options?: { policyBudget?: { toolCalls: number; maxToolCalls: number } },
        ) => {
          expect(options?.policyBudget).toMatchObject({ toolCalls: 0, maxToolCalls: 8 });
          return 'Review has no completed declaration';
        },
      );
      const turn = {
        runtimePlan: { profileDelegates: [], accessCeiling: 'full' },
        policyBudget: parentPolicy,
        subagentBudget: createSubagentBudgetState(),
        generation: 1,
        signal: new AbortController().signal,
        isLive: () => true,
        registerProducer: () => () => undefined,
        eventSink: { sessionId, onEvent: () => undefined },
      } as unknown as TurnHandle;
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'profile',
        getActiveTurn: () => turn,
      });
      const [tool] = runner.createSubagentTools('general', sessionId);
      await tool.execute('review-call', { ...testCapsule(), taskId: task.id, profile: 'general' } as unknown as Record<
        string,
        unknown
      >);
      expect(sendProfileMessage).toHaveBeenCalledOnce();
      const execution = (await registry.listExecutions(task.id))[0];
      expect(execution?.budget).toMatchObject({ toolCalls: 0, maxToolCalls: 8 });
      expect(execution?.status).toBe('blocked');
      expect((await registry.getRootBudget(execution!.rootBudgetId!))?.toolCalls).toBeGreaterThanOrEqual(800);

      const inconsistentTask = await registry.createTask('Budget inconsistency');
      const inconsistentRunner = wireSubagentRunner({
        sendProfileMessage: async (_agent, _content, options) => {
          options!.policyBudget!.toolCalls = 9;
          return 'Untrusted child result';
        },
        systemPromptForAgent: () => 'profile',
        getActiveTurn: () => turn,
      });
      const [inconsistentTool] = inconsistentRunner.createSubagentTools('general', sessionId);
      await expect(
        inconsistentTool.execute('inconsistent-call', {
          ...testCapsule(),
          taskId: inconsistentTask.id,
          profile: 'general',
        } as unknown as Record<string, unknown>),
      ).rejects.toThrow(/budget/i);
      const inconsistentExecution = (await registry.listExecutions(inconsistentTask.id))[0];
      expect(inconsistentExecution?.status).toBe('failed');
      expect((await registry.getTask(inconsistentTask.id))?.status).toBe('blocked');
    } finally {
      if (originalUserData === undefined) delete process.env.GPU_AGENT_USER_DATA;
      else process.env.GPU_AGENT_USER_DATA = originalUserData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when the capsule is missing required fields', async () => {
    const sendProfileMessage = vi.fn(async () => 'should-not-run');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const [tool] = runner.createSubagentTools('debugger', 'sess-1');
    const result = await tool.execute('tc-missing', { task: 'do work' } as never);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('DELEGATION_CAPSULE_INVALID'),
    });
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });

  it('authorizes only frozen profileDelegates and denies others', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => 'child done',
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () =>
        ({
          runtimePlan: { profileDelegates: ['general'], accessCeiling: 'full' },
          registerProducer: () => () => undefined,
          subagentBudget: createSubagentBudgetState(),
          signal: new AbortController().signal,
          policyBudget: createPolicyBudgetState(),
          generation: 1,
          isLive: () => true,
          eventSink: { sessionId: 'sess-1', onEvent: () => undefined },
        }) as unknown as TurnHandle,
    });
    const [tool] = runner.createSubagentTools('debugger', 'sess-1');
    const allowed = await tool.execute(
      'tc-allowed',
      testCapsule({ task: 'do work', profile: 'general' }) as unknown as Record<string, unknown>,
    );
    expect(allowed.details).toMatchObject({ profile: 'general', status: 'complete' });
    await expect(
      tool.execute('tc-denied', testCapsule({ task: 'do work', profile: 'ask' }) as unknown as Record<string, unknown>),
    ).rejects.toThrow(
      /SUBAGENT_DELEGATE_DENIED.*ask is not an Agent this turn may delegate to\. It may delegate to: debugger, general\./,
    );
  });

  it('never delegates to a Mission, including a Mission that omits profile and would run as itself', async () => {
    const runner = wireSubagentRunner({
      sendProfileMessage: async () => 'child done',
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () =>
        ({
          ...delegatingTurn(),
          runtimePlan: { profileDelegates: ['general', 'analyzer'], accessCeiling: 'full' },
        }) as unknown as TurnHandle,
    });
    const [missionTool] = runner.createSubagentTools('analyzer', 'sess-1');
    await expect(
      missionTool.execute('tc-self', testCapsule({ task: 'plan more' }) as unknown as Record<string, unknown>),
    ).rejects.toThrow(
      /SUBAGENT_DELEGATE_DENIED.*analyzer is not an Agent this turn may delegate to\. It may delegate to: general\./,
    );
    const [generalTool] = runner.createSubagentTools('general', 'sess-1');
    await expect(
      generalTool.execute(
        'tc-mission',
        testCapsule({ task: 'plan more', profile: 'analyzer' }) as unknown as Record<string, unknown>,
      ),
    ).rejects.toThrow(/SUBAGENT_DELEGATE_DENIED.*It may delegate to: general\./);
  });

  it.each([{ model: 'openai:gpt-5.6-sol' }, { reasoningLevel: 'low' }])(
    'rejects parent-provided model controls in the Capsule',
    async (override) => {
      const sendProfileMessage = vi.fn(async () => 'should-not-run');
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'fallback',
        getActiveTurn: () => null,
      });
      const [tool] = runner.createSubagentTools('debugger', 'owner');
      const result = await tool.execute('parent-tool', { ...testCapsule(), ...override });
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('DELEGATION_CAPSULE_INVALID') });
      expect(sendProfileMessage).not.toHaveBeenCalled();
    },
  );

  it('rejects a child without an explicit model or configured profile route before dispatch', async () => {
    const finish = vi.spyOn(delegationTraceStore, 'finish').mockImplementation(() => undefined);
    const profiles = vi.spyOn(agentManifestService, 'getEffectiveProfiles').mockReturnValueOnce([
      {
        id: 'general',
        enabled: true,
        instructions: 'General profile instructions',
        tools: [],
        skills: [],
        mcpServers: [],
        handoffs: [],
        agents: [],
        compiledRoute: { agentId: 'general', providerId: '', modelId: '' },
      },
    ] as never);
    const sendProfileMessage = vi.fn(async () => 'should-not-run');
    try {
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'fallback',
        getActiveTurn: () => null,
      });
      const result = await runner.runSubagent({
        parentAgentId: 'debugger',
        parentAccessCeiling: 'full',
        parentToolCallId: 'parent-tool',
        targetProfile: 'general',
        capsule: testCapsule(),
        parentSessionId: 'owner',
      });
      expect(result.status).toBe('failed');
      expect(result.text).toMatch(/MODEL_ROUTE_REQUIRED.*Settings/);
      expect(finish).toHaveBeenCalledWith(
        'owner',
        'parent-tool',
        expect.any(String),
        'failed',
        expect.any(String),
        'MODEL_ROUTE_REQUIRED',
      );
      expect(sendProfileMessage).not.toHaveBeenCalled();
    } finally {
      profiles.mockRestore();
      finish.mockRestore();
    }
  });

  it('projects an unavailable Agent as a configuration failure without dispatch', async () => {
    const profiles = vi.spyOn(agentManifestService, 'getEffectiveProfiles').mockReturnValueOnce([]);
    const finish = vi.spyOn(delegationTraceStore, 'finish').mockImplementation(() => undefined);
    const sendProfileMessage = vi.fn(async () => 'should-not-run');
    try {
      const runner = wireSubagentRunner({
        sendProfileMessage,
        systemPromptForAgent: () => 'fallback',
        getActiveTurn: () => null,
      });
      const result = await runner.runSubagent({
        parentAgentId: 'debugger',
        parentAccessCeiling: 'full',
        parentToolCallId: 'missing-agent',
        targetProfile: 'general',
        capsule: testCapsule(),
        parentSessionId: 'owner',
      });
      expect(result.status).toBe('failed');
      expect(finish).toHaveBeenCalledWith(
        'owner',
        'missing-agent',
        expect.any(String),
        'failed',
        'AGENT_PROFILE_UNAVAILABLE: general',
        'AGENT_PROFILE_UNAVAILABLE',
      );
      expect(sendProfileMessage).not.toHaveBeenCalled();
    } finally {
      profiles.mockRestore();
      finish.mockRestore();
    }
  });

  it.each([
    {
      error: new DelegationConfigurationError('MODEL_UNAVAILABLE', 'MODEL_UNAVAILABLE: route'),
      expected: 'MODEL_UNAVAILABLE',
    },
    {
      error: new DelegationConfigurationError('DELEGATION_REASONING_UNSUPPORTED', 'unsupported'),
      expected: 'DELEGATION_REASONING_UNSUPPORTED',
    },
    { error: new Error('MODEL_UNAVAILABLE: arbitrary execution error'), expected: undefined },
  ])('projects only trusted preparation failures as configuration errors', async ({ error, expected }) => {
    const finish = vi.spyOn(delegationTraceStore, 'finish').mockImplementation(() => undefined);
    try {
      const runner = wireSubagentRunner({
        sendProfileMessage: async () => {
          throw error;
        },
        systemPromptForAgent: () => 'fallback',
        getActiveTurn: () => null,
      });
      const result = await runner.runSubagent({
        parentAgentId: 'debugger',
        parentAccessCeiling: 'full',
        parentToolCallId: 'typed-error',
        targetProfile: 'general',
        capsule: testCapsule(),
        parentSessionId: 'owner',
      });
      expect(result.status).toBe('failed');
      expect(finish).toHaveBeenCalledWith(
        'owner',
        'typed-error',
        expect.any(String),
        'failed',
        error.message,
        expected,
      );
    } finally {
      finish.mockRestore();
    }
  });

  it('uses the selected Agent model and reasoning without inheriting the parent override', async () => {
    const sendProfileMessage = vi.fn(async () => 'child done');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'ask',
      capsule: testCapsule(),
      parentSessionId: 'parent',
    });
    expect(sendProfileMessage).toHaveBeenCalledWith(
      'ask',
      expect.stringContaining('"task":"inspect"'),
      expect.objectContaining({
        modelOverride: { providerId: 'openai', modelId: 'gpt-5.6-sol' },
        turnControls: { reasoningLevel: 'low', maxContextMode: false, fastModel: false },
        sessionId: expect.stringContaining('::subagent::'),
        extraPromptSegments: expect.arrayContaining([
          expect.objectContaining({ kind: 'delegation-capsule', id: 'delegation:contract' }),
        ]),
        excludeGpuLeaseTools: true,
        frozenDelegationCapsule: expect.objectContaining({}),
      }),
    );
  });

  it('grants a delegated lease before the child turn and revokes it after', async () => {
    clearGpuContextLeases();
    setGpuRuntimeContextForSession(
      'parent',
      {
        contextId: 'ctx-live',
        runtimeOwner: 'local',
        ownerLeaseId: 'lease:live',
        backend: 'local',
        updatedAt: Date.now(),
        captureId: 'cap-live',
      } satisfies GpuRuntimeContext,
      { projectId: 'proj-1' },
    );
    let childSessionId = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) => {
        childSessionId = options?.sessionId ?? '';
        expect(
          assertGpuContextLeaseOwnership({
            sessionId: childSessionId,
            projectId: 'proj-1',
          })?.contextId,
        ).toBe('ctx-live');
        expect(options?.excludeGpuLeaseTools).toBe(false);
        return 'used gpu';
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const parentTurn = {
      turnId: 'turn-parent',
      subagentBudget: createSubagentBudgetState(),
      signal: new AbortController().signal,
      policyBudget: createPolicyBudgetState(),
      generation: 1,
      isLive: () => true,
      registerProducer: () => () => undefined,
      eventSink: { sessionId: 'parent', projectId: 'proj-1', onEvent: () => undefined },
    } as unknown as TurnHandle;
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'executor',
      capsule: testCapsule({ domainExtensions: { gpu: { requiresLease: true } } }),
      parentSessionId: 'parent',
      projectId: 'proj-1',
      parentTurn,
    });
    expect(result.status).toBe('complete');
    expect(childSessionId).toContain('::subagent::');
    expect(getGpuContextLease(childSessionId)).toBeNull();
    expect(getGpuContextLease('parent')?.contextId).toBe('ctx-live');
    clearGpuContextLeases();
  });

  it('revokes the delegated lease when the child throws', async () => {
    clearGpuContextLeases();
    setGpuRuntimeContextForSession(
      'parent',
      {
        contextId: 'ctx-live',
        runtimeOwner: 'local',
        ownerLeaseId: 'lease:live',
        backend: 'local',
        updatedAt: Date.now(),
      } satisfies GpuRuntimeContext,
      { projectId: 'proj-1' },
    );
    let childSessionId = '';
    const runner = wireSubagentRunner({
      sendProfileMessage: async (_agentId, _content, options) => {
        childSessionId = options?.sessionId ?? '';
        expect(getGpuContextLease(childSessionId)?.delegatedFrom).toBe('parent');
        throw new Error('child boom');
      },
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'executor',
      capsule: testCapsule({ domainExtensions: { gpu: { requiresLease: true } } }),
      parentSessionId: 'parent',
      projectId: 'proj-1',
      parentTurn: {
        turnId: 'turn-parent',
        subagentBudget: createSubagentBudgetState(),
        registerProducer: () => () => undefined,
        generation: 1,
        signal: new AbortController().signal,
        policyBudget: createPolicyBudgetState(),
        isLive: () => true,
        eventSink: { sessionId: 'parent', projectId: 'proj-1' },
      } as unknown as TurnHandle,
    });
    expect(result.status).toBe('failed');
    expect(result.text).toBe('child boom');
    expect(getGpuContextLease(childSessionId)).toBeNull();
    expect(getGpuContextLease('parent')?.contextId).toBe('ctx-live');
    clearGpuContextLeases();
  });

  it.each(['ask', 'executor'])('refuses a shell-only child or a denied delegation (%s)', async (targetProfile) => {
    const sendProfileMessage = vi.fn(async () => 'unexpected');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    await expect(
      runner.runSubagent({
        parentAgentId: 'general',
        parentAccessCeiling: 'full',
        parentToolCallId: 'shell-only',
        targetProfile,
        parentTurn: {
          runtimePlan: { policy: { deniedTools: targetProfile === 'ask' ? [] : ['gpu'] } },
        } as unknown as TurnHandle,
        capsule: testCapsule({ domainExtensions: { gpu: { requiresLease: true } } }),
        parentSessionId: 'parent',
        projectId: 'proj-1',
      }),
    ).rejects.toThrow(/GPU_LEASE_DELEGATE_DENIED/);
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });

  it('fail-closes a lease-holding child when the parent has no GPU lease', async () => {
    clearGpuContextLeases();
    const sendProfileMessage = vi.fn(async () => 'should-not-run');
    const runner = wireSubagentRunner({
      sendProfileMessage,
      systemPromptForAgent: () => 'fallback',
      getActiveTurn: () => null,
    });
    const result = await runner.runSubagent({
      parentAgentId: 'debugger',
      parentAccessCeiling: 'full',
      parentToolCallId: 'parent-tool',
      targetProfile: 'executor',
      capsule: testCapsule({ domainExtensions: { gpu: { requiresLease: true } } }),
      parentSessionId: 'parent',
      projectId: 'proj-1',
      parentTurn: {
        turnId: 'turn-parent',
        subagentBudget: createSubagentBudgetState(),
        registerProducer: () => () => undefined,
        generation: 1,
        signal: new AbortController().signal,
        policyBudget: createPolicyBudgetState(),
        isLive: () => true,
        eventSink: { sessionId: 'parent' },
      } as unknown as TurnHandle,
    });
    expect(result.status).toBe('failed');
    expect(result.text).toMatch(/GPU_LEASE_DELEGATE_DENIED/);
    expect(sendProfileMessage).not.toHaveBeenCalled();
  });
});

it('enforces Capsule budget in child requests and aborts a pending provider at its deadline', async () => {
  const parent = createPolicyBudgetState({
    maxToolCalls: 100,
    maxSubagents: 10,
    maxChildDepth: 3,
    maxWallTimeMs: 60000,
  });
  let captured = false;
  const runner = wireSubagentRunner({
    sendProfileMessage: async (_agent, _content, options) => {
      captured = true;
      expect(options?.policyBudget?.maxToolCalls).toBe(1);
      expect(reserveDispatchBudget(options?.policyBudget, { toolCalls: 1, subagents: 0 }).ok).toBe(true);
      expect(reserveDispatchBudget(options?.policyBudget, { toolCalls: 1, subagents: 0 }).ok).toBe(false);
      return new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    },
    systemPromptForAgent: () => 'profile',
    getActiveTurn: () => null,
  });
  const result = await runner.runSubagent({
    parentAgentId: 'general',
    parentAccessCeiling: 'full',
    targetProfile: 'general',
    parentToolCallId: 'dispatch',
    parentSessionId: 'budget-parent',
    policyBudget: parent,
    capsule: testCapsule({ budget: { maxToolCalls: 1, maxSubagents: 0, maxWallTimeMs: 30 } }),
  });
  expect(captured).toBe(true);
  expect(result.status).toBe('cancelled');
  expect(parent.maxToolCalls).toBe(100);
  expect(parent.toolCalls).toBe(1);
  expect(parent.subagents).toBe(1);
});

it('forwards a child approval with its actual execution identity and controlled parent answer', async () => {
  const approvals = new AgentToolApprovalRequestService();
  const events: import('@shared/types/agentRuntime').AgentEvent[] = [];
  const runner = wireSubagentRunner({
    getActiveTurn: () => null,
    systemPromptForAgent: () => 'profile',
    sendProfileMessage: async (_agent, _content, options) => {
      const approved = await approvals.request({
        agentId: 'general',
        sessionId: options!.sessionId,
        turnId: 'child-permission-turn',
        toolCallId: 'mutation',
        toolName: 'shell',
        argumentsSha256: 'a'.repeat(64),
        reason: 'Write scoped output',
        risk: 'high',
        context: { sessionId: options!.sessionId, turnId: 'child-permission-turn' },
        signal: options?.signal,
        onEvent: options?.onEvent,
      });
      return approved ? 'approved child output' : 'denied';
    },
  });
  const result = await runner.runSubagent({
    parentAgentId: 'general',
    parentAccessCeiling: 'full',
    targetProfile: 'general',
    parentToolCallId: 'dispatch-tool',
    executionId: 'durable-execution-7',
    parentSessionId: 'parent',
    capsule: testCapsule(),
    parentOnEvent: (event) => {
      events.push(event);
      if (event.type === 'approval.requested') {
        const { approvalId } = event.payload;
        expect(approvalId).toMatch(/^tool-approval-mutation-.+/);
        approvals.answer({ sessionId: 'parent', turnId: 'child-permission-turn', approvalId, approved: true });
      }
    },
  });
  expect(result.status).toBe('complete');
  expect(events.find((event) => event.type === 'approval.requested')).toMatchObject({
    sessionId: 'parent',
    payload: {
      delegatedRequest: { executionId: 'durable-execution-7', turnId: 'child-permission-turn' },
      risk: 'high',
    },
  });
});
