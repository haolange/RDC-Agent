import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
}));
vi.mock('../../hooks/runtimeHookDispatch', () => ({ dispatchRuntimeHooks: vi.fn(async () => true) }));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: { providerConnections: { get: () => undefined, list: () => [] } },
}));
vi.mock('../../runtime/RuntimeLogService', () => ({ runtimeLogService: { log: vi.fn() } }));
vi.mock('../context/DebuggerLlmService', () => ({ debuggerLlmService: { recordAgentTurnUsage: vi.fn() } }));
vi.mock('../../sessions/run/handoffSkills', () => ({ assertApprovedExecutionCurrent: vi.fn() }));
vi.mock('./DirectTaskTurnLifecycle', async (importOriginal) => ({
  declaredTaskSettlement: (await importOriginal<typeof import('./DirectTaskTurnLifecycle')>()).declaredTaskSettlement,
  listUnfinishedDirectTasks: vi.fn(async () => []),
  listActiveDelegations: vi.fn(async () => []),
  settleUnfinishedDirectTasks: vi.fn(async () => 0),
  requireDirectTaskSettlement: vi.fn(async () => undefined),
  settleJoinedTurnTaskExecutions: vi.fn(async () => undefined),
}));
const gate = vi.hoisted(() => ({
  reviews: () => true,
  decide: vi.fn(),
  noteUnreviewedDeclaration: vi.fn(),
  noteConditionsChanged: vi.fn(),
  pendingObligation: () => undefined,
  acceptedIsCurrent: async () => true,
  terminalFailure: null as { toolCallId: string; error: Error } | null,
}));
vi.mock('./TurnClosingReview', () => ({
  createTurnClosingReview: (run: { preparedRuntime: { approvedExecution?: unknown } }) =>
    run.preparedRuntime.approvedExecution ? gate : null,
}));

import { AppError } from '@shared/errors/appError';
import { DEFAULT_GPU_CLI_INVOKER } from '@shared/constants/appSettingsDefaults';
import { MissionCompletionError } from '../../investigation/missionCompletionContract';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { gpuExecutionReceipts, type GpuExecutionReceipt } from '../../gpu-tool/GpuExecutionReceipts';
import { setGpuRuntimeContextForSession } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { bindGpuTurn, freezeGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { compileFixturePolicy } from '../../testing/policyFixture';
import { CONTRACT_OBLIGATIONS } from '../../testing/investigationTestFixtures';
import { TaskRegistry } from '../tasks';
import { createSessionTaskStore } from '../tasks/sessionTaskStore';
import { AgentTurnRunner, type AgentTurnRunnerDeps } from './AgentTurnRunner';
import { turnCoordinator, type TurnCompletionDeclaration, type TurnHandle } from './TurnCoordinator';
import { CompletionChecklistError } from './TurnCompletionChecklist';
import { listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import type { AgentSlot } from './AgentSlotRegistry';
import type { AgentLoopEvent, AssistantMessage } from '../core/types';
import type { PreparedAgentRuntime } from './orchestratorTypes';
import type { AgentSlotRequest } from './AgentSlotFactory';
import type { TurnCompletionReadinessValidator, TurnCompletionValidator } from '../agent/TurnCompletionValidator';
import type { GpuOperationDefinition } from '../../gpu-tool/GpuOperationCatalog';

let userData = '';
const previousUserData = process.env.GPU_AGENT_USER_DATA;
beforeAll(() => {
  userData = mkdtempSync(path.join(os.tmpdir(), 'turn-completion-'));
  process.env.GPU_AGENT_USER_DATA = userData;
});
afterAll(() => {
  if (previousUserData === undefined) delete process.env.GPU_AGENT_USER_DATA;
  else process.env.GPU_AGENT_USER_DATA = previousUserData;
  rmSync(userData, { recursive: true, force: true });
});

/** General fills the contract's required output with a completed Task, as an approved run must before completing. */
async function fillRequiredOutputs(sessionId: string): Promise<void> {
  const registry = new TaskRegistry(createSessionTaskStore(sessionId));
  const [task] = await registry.createTasks([{ subject: 'Answer the question' }]);
  const execution = await registry.startExecution(task!.id, {
    mode: 'direct',
    frozenPlanRef: 'turn:fixture:generation:1',
    budget: { toolCalls: 0 },
  });
  const outputs = Object.fromEntries(CONTRACT_OBLIGATIONS.requiredOutputs.map(({ key }) => [key, 'Answered.']));
  await registry.settleExecution(execution.id, {
    expectedGeneration: execution.generation,
    status: 'completed',
    result: { disposition: 'completed', summary: 'Answered.', outputs },
  });
}

/** turn_complete's domain readiness as the tool applies it: every unmet item refused together. */
async function assertReadiness(turn: TurnHandle, declaration: TurnCompletionDeclaration): Promise<void> {
  const gaps = (await turn.completionReadinessGaps?.(declaration, { preview: false })) ?? [];
  if (gaps.length) throw new CompletionChecklistError(gaps);
}

function harness(
  scope: string,
  validateCompletion: TurnCompletionValidator,
  approvedPlan = false,
  validateCompletionReadiness: TurnCompletionReadinessValidator = () => undefined,
  onPrompt?: (turn: TurnHandle, request: AgentSlotRequest) => Promise<void>,
  onEvents?: (
    turn: TurnHandle,
    emit: (event: AgentLoopEvent) => void,
    assistant: (text: string, withTool?: boolean) => AssistantMessage,
    messages: AssistantMessage[],
  ) => void,
) {
  const terminal = vi.fn();
  const preparedRuntime = {
    promptPlan: {
      systemPrompt: 'Frozen instructions',
      segments: [],
    },
    runtimeTools: { definitions: [], toolMap: new Map() },
    activeToolDefinitions: [],
    routeCapability: { toolCallingMode: 'disabled' },
    mcpConnectionErrors: [],
    promptCache: {},
    credentialHandle: 'fixture',
    effectivePlan: {
      fingerprint: 'frozen-plan',
      toolAllowlist: [],
      completionContract: 'investigation-report',
      investigationMission: 'debugger',
      profileHandoffs: [],
      policy: { maxTurns: 5, maxToolCalls: 5, maxSubagents: 1, maxChildDepth: 1, maxWallTimeMs: 10_000 },
    },
  } as unknown as PreparedAgentRuntime;
  let emit: (event: AgentLoopEvent) => void = () => undefined;
  let slotRequest: AgentSlotRequest;
  const messages: AssistantMessage[] = [];
  const assistant = (text: string, withTool = false): AssistantMessage => ({
    role: 'assistant',
    provider: 'fixture',
    model: 'model',
    timestamp: 1,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stopReason: withTool ? 'toolUse' : 'stop',
    content: [
      { type: 'text', text },
      ...(withTool ? [{ type: 'toolCall' as const, id: 'call', name: 'turn_complete', arguments: {} }] : []),
    ],
  });
  const slot = {
    agent: {
      messages,
      state: { tools: [] },
      activeLoopPromise: null,
      subscribe: (listener: typeof emit) => {
        emit = listener;
        return () => undefined;
      },
      prompt: async () => {
        const turn = turnCoordinator.getActive(scope)!;
        await onPrompt?.(turn, slotRequest);
        turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
        if (approvedPlan) {
          turn.completionDeclaration = null;
          turn.approvedPlan = {
            toolCallId: 'plan-call',
            hash: 'hash',
            target: 'general',
            frozenUri: 'session://plans/plan.md',
            planId: 'plan',
          };
        }
        if (onEvents) {
          onEvents(turn, emit, assistant, messages);
          return;
        }
        const declaration = assistant('Report id and hash in tool commentary', true);
        messages.push(declaration);
        emit({ type: 'message_end', message: declaration });
        if (!approvedPlan) {
          const final = assistant('  Canonical final answer  ');
          messages.push(final);
          emit({ type: 'message_end', message: final });
        }
      },
      abortAndJoin: vi.fn(async () => undefined),
    },
    requests: { last: { id: 'llm-call-1', turnKey: 'turn', breakdown: [] } },
    activatedDeferredTools: new Set<string>(),
  } as unknown as AgentSlot;
  const runner = new AgentTurnRunner({
    validateCompletion,
    validateCompletionReadiness,
    slots: { flush: vi.fn() },
    deferredActivation: { resolveActivatedSet: () => new Set<string>() },
    tools: { resolveRuntimeTools: () => preparedRuntime.runtimeTools, createToolSignature: () => '' },
    toolExecutors: { createToolExecutor: () => ({}) },
  } as unknown as AgentTurnRunnerDeps);
  vi.spyOn(runner, 'getOrCreateAgentSlot').mockImplementation((request) => {
    slotRequest = request;
    return slot;
  });
  const run = (agentId = 'custom-planner') =>
    runner.runAgentTurn({
      agentId,
      profileId: agentId,
      providerId: 'fixture',
      modelId: 'model',
      content: 'Inspect',
      sessionId: scope,
      turnId: 'owning-turn',
      toolAllowlist: [],
      contextTokenLimit: 1000,
      preparedRuntime,
      options: {
        requestPlan: createTestRequestPlan({
          providerId: 'fixture',
          adapterId: 'openai-compatible',
          catalogRevision: 'test',
          routeRevision: 'test',
          selectedModelId: 'model',
          effectiveModelId: 'model',
          appliedBindingIds: [],
          route: { protocol: 'OpenAICompatibleChatCompletions', baseUrl: 'https://example.test', source: 'catalog' },
          headers: {},
          bodyPatch: {},
          contextBudgetTokens: 1000,
          contextMode: 'normal',
          contextWindowTokens: 2000,
          activeTierId: 'normal',
          fastMode: false,
          reasoningWire: {
            selection: 'off',
            control: {
              kind: 'none',
              supportsOff: true,
              levels: [],
              defaultSelection: 'off',
              wireProfile: { kind: 'none' },
            },
          },
        }),
      },
      terminalContext: terminal,
    });
  return { run, terminal, preparedRuntime };
}

describe('Agent turn completion boundary', () => {
  it('continues a Mission planning turn until a plan is submitted or a report is declared for validation', async () => {
    const validate = vi.fn();
    const { run, preparedRuntime } = harness(
      'mission-planning-boundary',
      validate,
      false,
      () => undefined,
      async (turn, request) => {
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toContain('plan_artifact');
        turn.approvedPlan = {
          toolCallId: 'plan-call',
          hash: 'hash',
          target: 'general',
          frozenUri: 'session://plans/plan.md',
          planId: 'plan',
        };
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        turn.approvedPlan = null;
        turn.completionDeclaration = { disposition: 'partial', evidenceRefs: [] };
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        turn.completionDeclaration = { disposition: 'blocked', evidenceRefs: [] };
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
      },
    );
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      profileHandoffs: [{ agent: 'general', label: 'Execute', prompt: '', surface: 'plan-gate' }],
    };
    await run();
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({
        disposition: 'completed',
        investigationMission: 'debugger',
      }),
    );
  });

  it('rejects a Mission planning turn that terminates without reaching a plan gate', async () => {
    const { run, preparedRuntime } = harness(
      'mission-planning-terminal',
      vi.fn(),
      false,
      () => undefined,
      undefined,
      (turn) => {
        turn.completionDeclaration = null;
      },
    );
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      profileHandoffs: [{ agent: 'general', label: 'Execute', prompt: '', surface: 'plan-gate' }],
    };
    await expect(run()).rejects.toThrow('MISSION_PLAN_REQUIRED');
  });
  it('keeps an existing partial final after empty reassessment only when no later tool work changed it', async () => {
    const exercise = async (withLaterTool: boolean) => {
      const validate = vi.fn();
      const { run, terminal } = harness(
        `completion-reassessment-${withLaterTool}`,
        validate,
        false,
        () => undefined,
        undefined,
        (turn, emit, assistant, messages) => {
          turn.completionDeclaration = { disposition: 'partial', evidenceRefs: [] };
          const final = assistant('Saved partial final answer');
          messages.push(final);
          emit({ type: 'message_end', message: final });
          if (withLaterTool) {
            turn.policyBudget.toolCalls++;
            const tool = assistant('', true);
            messages.push(tool);
            emit({ type: 'message_end', message: tool });
          }
          const empty = assistant('');
          messages.push(empty);
          emit({ type: 'message_end', message: empty });
        },
      );
      await run();
      return { validate, receipt: terminal.mock.calls[0]?.[5] };
    };
    const unchanged = await exercise(false);
    expect(unchanged.validate).toHaveBeenCalledWith(
      expect.objectContaining({
        disposition: 'partial',
        finalAnswerText: 'Saved partial final answer',
      }),
    );
    expect(unchanged.receipt).toMatchObject({ finalAnswerText: 'Saved partial final answer' });
    const changed = await exercise(true);
    expect(changed.receipt).toMatchObject({ finalAnswerText: '' });
  });

  it.each(['completion-root', 'completion-root::subagent::child'])(
    'validates the frozen contract exactly once for %s and issues its receipt',
    async (scope) => {
      const validate = vi.fn();
      const { run, terminal } = harness(scope, validate);
      await run();
      expect(validate).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: 'custom-planner',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: scope,
          finalAnswerText: 'Canonical final answer',
          disposition: 'completed',
        }),
      );
      expect(terminal.mock.calls[0]?.[1]).toBe('complete');
      expect(terminal.mock.calls[0]?.[5]).toEqual({
        turnId: 'owning-turn',
        initialRuntimePlanFingerprint: 'frozen-plan',
        runtimePlanFingerprint: 'frozen-plan',
        runtimeEpochs: [],
        finalAnswerText: 'Canonical final answer',
      });
    },
  );

  it('does not issue a success receipt when the domain contract fails', async () => {
    const failure = new MissionCompletionError('missing_report', 'report missing');
    const validate = vi.fn(() => {
      throw failure;
    });
    const { run, terminal } = harness('completion-failed', validate);
    await expect(run()).rejects.toBe(failure);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(terminal.mock.calls[0]?.[1]).toBe('error');
    expect(terminal.mock.calls[0]?.[5]).toBeUndefined();
  });

  it('fails the turn with the closing-review code and no receipt when its review could not finish', async () => {
    const failure = new AppError('CLOSING_REVIEW_PROVIDER_FAILED', 'server_error: unavailable');
    const validate = vi.fn();
    const { run, terminal, preparedRuntime } = harness(
      'completion-closing-failed',
      validate,
      false,
      undefined,
      async () => {
        gate.terminalFailure = { toolCallId: 'call', error: failure };
      },
    );
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'debugger' },
    };
    try {
      await expect(run()).rejects.toBe(failure);
    } finally {
      gate.terminalFailure = null;
    }
    expect(validate).not.toHaveBeenCalled();
    expect(terminal.mock.calls[0]?.[1]).toBe('error');
    expect(terminal.mock.calls[0]?.[5]).toBeUndefined();
  });

  it('does not bind plan tool commentary as a final answer', async () => {
    const validate = vi.fn();
    const { run, terminal } = harness('completion-plan', validate, true);
    await run();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ finalAnswerText: '', disposition: undefined }));
    expect(terminal.mock.calls[0]?.[4]).toMatchObject({ planId: 'plan' });
    expect(terminal.mock.calls[0]?.[5]).toMatchObject({ finalAnswerText: '' });
  });

  it('keeps ordinary conversation on its frozen final-answer contract', async () => {
    const validate = vi.fn();
    const { run, preparedRuntime } = harness('completion-conversation', validate);
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      completionContract: 'final-answer',
      investigationMission: null,
    };
    await run();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({ completionContract: 'final-answer', investigationMission: undefined }),
    );
  });

  it('continues an ordinary session with an unsettled direct Task before accepting its final answer', async () => {
    const unfinished = vi.mocked(listUnfinishedDirectTasks);
    unfinished
      .mockResolvedValueOnce([{ executionId: 'execution', taskId: 'unfinished-task' }])
      .mockResolvedValueOnce([]);
    const { run, preparedRuntime } = harness(
      'completion-direct-task',
      vi.fn(),
      false,
      () => undefined,
      async (turn, request) => {
        const budget = turn.policyBudget;
        turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
        const feedback = await request.beforeTerminalResponse?.({ content: [] } as never);
        expect(feedback).toContain('unfinished-task');
        expect(feedback).toContain('Continue useful work');
        expect(feedback).toContain('concrete blocker');
        expect(feedback).toContain('previous completion declaration is no longer active');
        expect(turn.completionDeclaration).toBeNull();
        expect(turn.policyBudget).toBe(budget);
        expect(unfinished).toHaveBeenLastCalledWith({
          sessionId: 'completion-direct-task',
          turnId: 'owning-turn',
          generation: turn.generation,
        });
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        expect(turn.policyBudget).toBe(budget);
      },
    );
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      completionContract: 'final-answer',
      investigationMission: null,
    };
    await run();
  });

  it('feeds a missing delegated result back to the same execution and accepts an honest partial declaration', async () => {
    const { run, preparedRuntime } = harness(
      'completion-delegated-result',
      vi.fn(),
      false,
      () => undefined,
      async (turn, request) => {
        const budget = turn.policyBudget;
        turn.completionDeclaration = null;
        const feedback = await request.beforeTerminalResponse?.({ content: [] } as never);
        expect(feedback).toContain('turn_complete');
        expect(feedback).toContain('result.outputs');
        expect(feedback).toContain('blocked');
        expect(turn.policyBudget).toBe(budget);
        const aborted = vi.spyOn(turn, 'isAborted', 'get').mockReturnValue(true);
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        aborted.mockRestore();
        turn.completionDeclaration = {
          disposition: 'partial',
          evidenceRefs: [],
          result: {
            summary: 'Evidence is missing',
            outputs: {},
            counterevidence: [],
            unresolved: [
              {
                gap: 'Missing source',
                attempted: 'Fixture attempt.',
                blocker: 'external' as const,
                resumeWhen: 'Fixture condition.',
              },
            ],
            scope: 'Delegated scope',
            sideEffects: [],
            recoveryState: [],
          },
        };
        expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toBeUndefined();
        expect(turn.policyBudget).toBe(budget);
      },
    );
    preparedRuntime.effectivePlan = { ...preparedRuntime.effectivePlan, delegationCapsule: {} as never };
    await run();
  });

  it('uses the approved plan Mission contract for the General execution instead of the General profile default', async () => {
    const validate = vi.fn();
    const { run, preparedRuntime } = harness('completion-approved-goal', validate);
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      completionContract: 'final-answer',
      investigationMission: null,
    };
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'analyzer', verificationTarget: 'observed_evidence' },
    };
    await run();
    expect(validate).toHaveBeenCalledWith(
      expect.objectContaining({
        completionContract: 'investigation-report',
        investigationMission: 'analyzer',
        verificationTarget: 'observed_evidence',
      }),
    );
  });

  it('binds the approved Mission to declaration readiness before tool execution', async () => {
    const readiness = vi.fn();
    const { run, preparedRuntime } = harness(
      'completion-approved-readiness',
      vi.fn(),
      false,
      readiness,
      async (turn) => {
        await assertReadiness(turn, { disposition: 'completed', evidenceRefs: [] });
      },
    );
    preparedRuntime.effectivePlan = {
      ...preparedRuntime.effectivePlan,
      completionContract: 'final-answer',
      investigationMission: null,
    };
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'optimizer' },
    };
    await run();
    expect(readiness).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'custom-planner',
        completionContract: 'investigation-report',
        investigationMission: 'optimizer',
        sessionId: 'completion-approved-readiness',
        disposition: 'completed',
        evidenceRefs: [],
      }),
    );
  });

  it.each([false, true])(
    'settles the current replay before a declaration or terminal answer without capture control (handoff %s)',
    async (handoff) => {
      const sessionId = 'completion-owned-intervention-' + handoff;
      const lease = setGpuRuntimeContextForSession(
        sessionId,
        {
          contextId: sessionId,
          replaySessionId: 'replay',
          captureFileId: 'capture',
          runtimeOwner: sessionId,
          ownerLeaseId: 'lease',
          backend: 'local',
          updatedAt: Date.now(),
        },
        { projectId: 'project' },
      )!;
      const operation = {
        name: 'fixture.change',
        scope: 'replay',
        effects: ['shader_replacement'],
        evidence_kind: 'intervention',
        prerequisites: [],
      } as unknown as GpuOperationDefinition;
      const change = {
        sessionId,
        experimentId: 'experiment',
        operation: operation.name,
        leaseVersion: lease.version,
        contextId: lease.contextId,
        replaySessionId: 'replay',
        completedAt: 2,
        evidence: { kind: 'intervention', replacementId: 'replacement' },
      } as GpuExecutionReceipt;
      const previous = {
        ...change,
        completedAt: 0,
        experimentId: 'concluded',
        evidence: { kind: 'intervention', replacementId: 'previous' },
      } as GpuExecutionReceipt;
      const rolledBack = {
        ...previous,
        startedAt: 1,
        evidence: { kind: 'rollback', replacementId: 'previous' },
      } as GpuExecutionReceipt;
      const signed = vi.spyOn(gpuExecutionReceipts, 'list').mockReturnValue([previous, rolledBack, change]);
      const { run, preparedRuntime } = harness(
        sessionId,
        vi.fn(),
        false,
        () => undefined,
        async (turn, request) => {
          expect(turn.captureControl).toBeNull();
          expect(turn.prepareCaptureControl).toBeTypeOf('function');
          for (const disposition of ['completed', 'partial'] as const) {
            const declaration = { disposition, evidenceRefs: [] };
            await expect(assertReadiness(turn, declaration)).rejects.toThrow(/Revert replacement in experiment/);
            turn.completionDeclaration = declaration;
            expect(await request.beforeTerminalResponse?.({ content: [] } as never)).toContain('fixture.restore');
            expect(turn.completionDeclaration).toBeNull();
          }
          setGpuRuntimeContextForSession(sessionId, null);
          const recovery = {
            summary: 'Owning replay is unavailable',
            outputs: {},
            counterevidence: [],
            sideEffects: [],
            scope: 'Replay',
            unresolved: [
              {
                gap: 'Verify restoration',
                attempted: 'Owner unavailable',
                blocker: 'external' as const,
                resumeWhen: 'Replay is available',
              },
            ],
            recoveryState: ['GPU_EXECUTION_DENIED: cannot verify restoration on the lost lease'],
          };
          await expect(
            assertReadiness(turn, { disposition: 'completed', result: recovery, evidenceRefs: [] }),
          ).rejects.toThrow('GPU_EXECUTION_DENIED');
          await expect(
            assertReadiness(turn, { disposition: 'partial', result: recovery, evidenceRefs: [] }),
          ).resolves.toBeUndefined();
        },
      );
      preparedRuntime.effectivePlan = {
        ...preparedRuntime.effectivePlan,
        accessCeiling: 'full',
        projectId: 'project',
        policy: compileFixturePolicy({}),
      };
      bindGpuTurn(
        preparedRuntime.effectivePlan,
        freezeGpuTurnBinding(
          { ...DEFAULT_GPU_CLI_INVOKER, enabled: true, command: 'fixture' },
          [operation, { ...operation, name: 'fixture.restore', evidence_kind: 'rollback' }],
          lease,
        ),
      );
      if (handoff) {
        preparedRuntime.approvedExecution = {
          offer: {} as never,
          investigation: { ...CONTRACT_OBLIGATIONS, mission: 'debugger' },
        };
        await fillRequiredOutputs(sessionId);
      }
      try {
        // The fixture submits a fresh completed answer after the guard. The terminal commit must check again.
        await expect(run('general')).rejects.toThrow('GPU_RESTORE_UNCONFIRMED');
      } finally {
        signed.mockRestore();
        setGpuRuntimeContextForSession(sessionId, null);
      }
    },
  );

  it('gives the model the signed baseline and the observed mismatch before invalidating completion', async () => {
    let feedback: Awaited<ReturnType<NonNullable<AgentSlotRequest['beforeTerminalResponse']>>>;
    const { run, preparedRuntime } = harness(
      'completion-restore',
      vi.fn(),
      false,
      () => undefined,
      async (turn, request) => {
        turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
        turn.captureControl = {
          restorationBlock: null,
          restorationFailures: () => [],
          restorationStatus: async () => ({
            restored: false,
            original: { inputId: 'capture', native: { eventId: 14 }, target: { textureId: 'target', outputSlot: 0 } },
            current: { inputId: 'capture', native: { eventId: 11 }, target: { textureId: 'target', outputSlot: 0 } },
            receipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: `sha256:${'a'.repeat(64)}` },
          }),
          recordTerminalRestoration: async () => true,
        } as never;
        feedback = await request.beforeTerminalResponse?.({ content: [] } as never);
        expect(turn.completionDeclaration).toBeNull();
      },
    );
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'analyzer' },
    };
    await fillRequiredOutputs('completion-restore');
    await run();
    expect(feedback).toContain('session://tool-outputs/baseline.json');
    expect(feedback).toContain('"eventId":14');
    expect(feedback).toContain('"eventId":11');
    expect(feedback).toContain('capture_restore');
    expect(feedback).toContain('turn_complete');
  });

  it('records unliftable restore failure codes from the host on the first partial declaration while rejecting completed', async () => {
    const { run, preparedRuntime } = harness(
      'completion-quarantined-capture',
      vi.fn(),
      false,
      () => undefined,
      async (turn) => {
        const status = vi.fn(async () => {
          throw new Error('GPU_SWITCH_BINDING_CHANGED: the prepared replay binding is no longer owned.');
        });
        turn.captureControl = {
          restorationBlock: null,
          restorationFailures: () => [],
          restorationStatus: status,
          recordTerminalRestoration: async () => false,
        } as never;
        const partial = {
          disposition: 'partial' as const,
          evidenceRefs: [],
          result: {
            summary: 'Replay is quarantined',
            outputs: {},
            counterevidence: [],
            unresolved: [
              {
                gap: 'Recovery was denied and the replay remains quarantined',
                attempted: 'Fixture attempt.',
                blocker: 'external' as const,
                resumeWhen: 'Fixture condition.',
              },
            ],
            scope: 'Approved capture',
            sideEffects: [],
            recoveryState: [],
          },
        };
        await expect(assertReadiness(turn, partial)).resolves.toBeUndefined();
        expect(partial).toMatchObject({
          captureRestoreFailures: [{ source: 'status', code: 'GPU_SWITCH_BINDING_CHANGED', exit: 'ask-user' }],
        });
        expect(status).toHaveBeenCalledTimes(1);
        await expect(
          assertReadiness(turn, {
            ...partial,
            disposition: 'completed',
          }),
        ).rejects.toThrow(/GPU_SWITCH_BINDING_CHANGED.*Do not declare completed/s);
        turn.captureControl = null;
      },
    );
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'debugger' },
    };
    await run();
  });

  it('records the partial and reviews the open work again once a capture mismatch has been restored', async () => {
    const { run, preparedRuntime } = harness(
      'completion-recovered-goal',
      vi.fn(),
      false,
      () => undefined,
      async (turn) => {
        let restored = false;
        const status = vi.fn(async () => ({
          restored,
          original: { inputId: 'capture' },
          current: { inputId: 'capture' },
          receipt: { uri: 'session://tool-outputs/baseline.json', expectedHash: 'a'.repeat(64) },
        }));
        turn.captureControl = {
          restorationBlock: null,
          restorationFailures: () => [],
          restorationStatus: status,
          recordTerminalRestoration: async () => true,
        } as never;
        const partial = {
          disposition: 'partial' as const,
          evidenceRefs: [],
          result: {
            summary: 'Work remains',
            outputs: {},
            counterevidence: [],
            unresolved: [
              {
                gap: 'A required check is unfinished',
                attempted: 'Fixture attempt.',
                blocker: 'external' as const,
                resumeWhen: 'Fixture condition.',
              },
            ],
            scope: 'Approved capture',
            sideEffects: [],
            recoveryState: [],
          },
        };
        const budget = turn.policyBudget;
        await expect(assertReadiness(turn, partial)).rejects.toThrow('Capture Restoration Required');
        restored = true;
        gate.noteConditionsChanged.mockClear();
        await expect(assertReadiness(turn, partial)).resolves.toBeUndefined();
        expect(gate.noteConditionsChanged).toHaveBeenCalledTimes(1);
        expect(turn.policyBudget).toBe(budget);
        await expect(assertReadiness(turn, partial)).resolves.toBeUndefined();
        expect(gate.noteConditionsChanged).toHaveBeenCalledTimes(1);
        expect(status).toHaveBeenCalledTimes(3);
        turn.captureControl = null;
      },
    );
    preparedRuntime.approvedExecution = {
      offer: {} as never,
      investigation: { ...CONTRACT_OBLIGATIONS, mission: 'analyzer' },
    };
    await run();
  });
});
