import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RuntimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { EventStream } from '../core/EventStream';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { assertMissionTurnCompletion } from '../../investigation/missionCompletionContract';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  evidenceOf,
  observedClaim,
  sampleCheckpoint,
  seedNote,
  writeDraft,
  writeReadyReport,
} from '../../testing/investigationTestFixtures';
import { createApprovedGoalClosingCheck } from '../orchestration/AgentTurnCompletionGuards';
import { createTurnCompletionTool } from '../orchestration/TurnControlTools';
import { TurnHandle } from '../orchestration/TurnCoordinator';
import { FileTaskStore, TaskRegistry, resolveSessionTasksDir } from '../tasks';
import { snapshotTaskRequirement } from '../tasks/TaskExecutionRequirements';
import { agentLoop, type AgentContext, type ToolExecutor } from './AgentLoop';
import { AgentLoopTerminationError, RUNTIME_NO_PROGRESS_INSTRUCTION } from './LoopProgressGuard';
import type {
  AgentLoopEvent,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  StreamOptions,
  ToolResultMessage,
} from '../core/types';
import type { ProviderStrategy } from '../core/ProviderRegistry';
import type { AgentTurnRun } from '../orchestration/AgentTurnRunner';
import type { ClosingReviewDecision, ClosingReviewGate } from '../orchestration/ClosingReviewGate';

const TEST_MODEL: Model = {
  id: 'test-model',
  name: 'Test model',
  provider: 'test-provider',
  api: 'test-api',
  contextWindow: 128_000,
  maxTokens: 4_096,
  reasoning: false,
  vision: false,
};

const TEST_REQUEST_PLAN = createTestRequestPlan({
  providerId: TEST_MODEL.provider,
  adapterId: 'openai-compatible',
  catalogRevision: 'test-catalog',
  routeRevision: 'test-route',
  selectedModelId: TEST_MODEL.id,
  effectiveModelId: TEST_MODEL.id,
  appliedBindingIds: [],
  route: {
    protocol: 'OpenAICompatibleChatCompletions',
    baseUrl: 'https://example.test',
    source: 'catalog',
  },
  headers: {},
  bodyPatch: {},
  contextBudgetTokens: TEST_MODEL.contextWindow,
  contextMode: 'normal',
  contextWindowTokens: TEST_MODEL.contextWindow,
  activeTierId: 'default',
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
});

function toolUseMessage(callIndex: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: `call-${callIndex}`,
        name: 'task_list',
        arguments: {},
      },
    ],
    model: TEST_MODEL.id,
    provider: TEST_MODEL.provider,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function providerStream(message: AssistantMessage): EventStream<AssistantMessageEvent, AssistantMessage> {
  const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
  void Promise.resolve().then(() => {
    stream.push({ type: 'start', partial: { ...message, content: [] } });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.complete(message);
  });
  return stream;
}

function textFromContext(context: Context): string {
  return context.messages
    .flatMap((message) => {
      if (message.role !== 'user') return [];
      return typeof message.content === 'string'
        ? [message.content]
        : message.content.filter((block) => block.type === 'text').map((block) => block.text);
    })
    .join('\n');
}

async function consume(stream: AsyncIterable<AgentLoopEvent>): Promise<void> {
  for await (const _event of stream) {
    // Drain the complete event stream so terminal errors surface to the caller.
  }
}

function createContext(): AgentContext {
  return {
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Inspect tasks.' }],
        timestamp: Date.now(),
      },
    ],
    runtime: {
      current: {
        revision: 2,
        activeTools: [],
        activatedDeferredTools: new Set<string>(),
      },
    },
  };
}

const toolExecutor = {
  async execute(toolCall: { id: string; name: string }): Promise<ToolResultMessage> {
    return {
      role: 'toolResult',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: [{ type: 'text', text: 'No tasks.' }],
      details: { count: 0 },
      isError: false,
      timestamp: Date.now(),
    };
  },
};

describe('AgentLoop progress termination', () => {
  it('uses the newly prepared identity on the next request without creating a user message', async () => {
    let current = 'old context';
    let calls = 0;
    const requests: Context[] = [];
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        requests.push(request);
        return providerStream(
          ++calls === 1
            ? toolUseMessage(1)
            : { ...toolUseMessage(2), content: [{ type: 'text', text: 'done' }], stopReason: 'stop' },
        );
      },
    };
    const executor: ToolExecutor = {
      execute: async (call) => {
        current = 'new context';
        return toolExecutor.execute(call);
      },
    };
    const { stream } = agentLoop(
      [],
      createContext(),
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        resolvePromptPlan: () => ({ systemPrompt: current, segments: [] }),
      },
      provider,
      executor,
    );
    await consume(stream);
    expect(requests.map((request) => request.systemPrompt)).toEqual(['old context', 'new context']);
    expect(requests[1].messages.filter((message) => message.role === 'user')).toHaveLength(1);
  });

  it.each([true, false])('starts and times only the actual tool effect (admitted=%s)', async (admitted) => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const events: AgentLoopEvent[] = [];
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: () =>
        providerStream(
          ++calls === 1
            ? toolUseMessage(1)
            : { ...toolUseMessage(2), content: [{ type: 'text', text: 'done' }], stopReason: 'stop' },
        ),
    };
    const executor: ToolExecutor = {
      execute: async (call, _signal, _update, onStart) => {
        entered();
        await gate;
        if (admitted) {
          onStart?.();
          onStart?.();
          now += 25;
        }
        return { ...(await toolExecutor.execute(call)), isError: !admitted };
      },
    };
    try {
      const { stream } = agentLoop(
        [],
        createContext(),
        {
          model: TEST_MODEL,
          convertToLlm: (messages) => messages as Message[],
          maxTurns: 2,
          streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        },
        provider,
        executor,
      );
      const draining = (async () => {
        for await (const event of stream) events.push(event);
      })();
      await waiting;
      expect(events.some((event) => event.type === 'tool_execution_start')).toBe(false);
      now = 5_000;
      release();
      await draining;
      expect(events.filter((event) => event.type === 'tool_execution_start')).toHaveLength(admitted ? 1 : 0);
      expect(events.find((event) => event.type === 'tool_execution_end')).toMatchObject({
        durationMs: admitted ? 25 : 0,
      });
    } finally {
      release();
      clock.mockRestore();
    }
  });

  it('samples live permission context per actual provider request without changing the frozen context or history', async () => {
    const permissions = new RuntimePermissionStateService();
    permissions.initialize('default');
    const context = createContext();
    context.systemPrompt = 'Frozen prompt';
    context.systemPromptSegments = [];
    const requestModes: string[] = [];
    const sourceHashes: string[] = [];
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        requestModes.push(request.systemPrompt!);
        sourceHashes.push(
          request.systemPromptSegments!.find((segment) => segment.id === 'runtime:permission')!.sourceHash,
        );
        if (++calls === 1) {
          permissions.commitMode('full-access');
          return providerStream(toolUseMessage(1));
        }
        return providerStream({ ...toolUseMessage(2), content: [{ type: 'text', text: 'done' }], stopReason: 'stop' });
      },
    };
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 2,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        resolvePermissionState: () => permissions.getSnapshot(),
      },
      provider,
      toolExecutor,
    );
    await consume(stream);
    expect(requestModes).toHaveLength(2);
    expect(requestModes[0]).toContain('Mode: default');
    expect(requestModes[1]).toContain('Mode: full-access');
    expect(requestModes.every((prompt) => prompt.split('# Current Runtime Permission').length === 2)).toBe(true);
    expect(sourceHashes[0]).not.toBe(sourceHashes[1]);
    expect(context.systemPrompt).toBe('Frozen prompt');
    expect(context.systemPromptSegments).toEqual([]);
    expect(JSON.stringify(context.messages)).not.toContain('Current Runtime Permission');
  });

  it('warns of the finite turn budget without persisting guidance or weakening the limit', async () => {
    const requestContexts: string[] = [];
    const offeredTools: number[] = [];
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, context) => {
        requestContexts.push(textFromContext(context));
        offeredTools.push(context.tools?.length ?? 0);
        calls += 1;
        const message = toolUseMessage(calls);
        if (calls === 6) {
          return providerStream({
            ...message,
            content: [{ type: 'text', text: 'unfinished work remains' }],
            stopReason: 'stop',
          });
        }
        return providerStream({
          ...message,
          content: [{ type: 'toolCall', id: `call-${calls}`, name: 'task_list', arguments: { page: calls } }],
        });
      },
    };
    const context = createContext();
    context.runtime!.current.activeTools = [
      { name: 'task_list', description: 'List tasks', parameters: { type: 'object' } },
    ];
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 6,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      provider,
      toolExecutor,
    );

    await consume(stream);
    expect(calls).toBe(6);
    expect(requestContexts[0]).not.toContain('<runtime_turn_budget');
    expect(
      requestContexts.slice(1).map((request) => request.match(/<runtime_turn_budget remaining="(\d)"/)?.[1]),
    ).toEqual(['5', '4', '3', '2', '1']);
    expect(requestContexts[5]).toContain('No tools are offered');
    expect(requestContexts[4]).toContain('last request with tools');
    expect(offeredTools).toEqual([1, 1, 1, 1, 1, 0]);
    expect(JSON.stringify(context.messages)).not.toContain('<runtime_turn_budget');
  });

  it('reserves the final request for a truthful answer after the last tool-capable request', async () => {
    const offeredTools: number[] = [];
    const context = createContext();
    context.runtime!.current.activeTools = [
      { name: 'turn_complete', description: 'Declare completion', parameters: { type: 'object' } },
    ];
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        offeredTools.push(request.tools?.length ?? 0);
        return providerStream(
          offeredTools.length === 1
            ? {
                ...toolUseMessage(1),
                content: [
                  { type: 'toolCall', id: 'complete', name: 'turn_complete', arguments: { disposition: 'partial' } },
                ],
              }
            : {
                ...toolUseMessage(2),
                content: [{ type: 'text', text: 'Partial: the experiment was not run.' }],
                stopReason: 'stop',
              },
        );
      },
    };
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 2,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      provider,
      toolExecutor,
    );

    await consume(stream);
    expect(offeredTools).toEqual([1, 0]);
    expect(context.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
  });

  it('commits mailbox data at a request boundary and retains it in later provider requests', async () => {
    const requestContexts: string[] = [];
    let calls = 0;
    let commits = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, context) => {
        requestContexts.push(textFromContext(context));
        calls += 1;
        const message =
          calls < 3
            ? toolUseMessage(calls)
            : {
                ...toolUseMessage(calls),
                content: [{ type: 'text' as const, text: 'done' }],
                stopReason: 'stop' as const,
              };
        return providerStream(message);
      },
    };
    const { stream } = agentLoop(
      [],
      createContext(),
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 5,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
        beforeRequestMessages: async () =>
          calls === 1
            ? {
                messages: [{ role: 'user', content: 'owner condition', timestamp: Date.now() }],
                commit: async () => {
                  commits += 1;
                },
              }
            : { messages: [] },
      },
      provider,
      toolExecutor,
    );
    await consume(stream);
    expect(requestContexts[0]).not.toContain('owner condition');
    expect(requestContexts[1]).toContain('owner condition');
    expect(requestContexts[2]).toContain('owner condition');
    expect(commits).toBe(1);
  });
  it('injects one ephemeral warning and stops after the third identical tool round', async () => {
    const requestContexts: string[] = [];
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, context) => {
        requestContexts.push(textFromContext(context));
        calls += 1;
        return providerStream(toolUseMessage(calls));
      },
    };
    const context = createContext();
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 10,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
      },
      provider,
      toolExecutor,
    );

    await expect(consume(stream)).rejects.toMatchObject({
      name: 'AgentLoopTerminationError',
      code: 'AGENT_NO_PROGRESS',
      turn: 3,
    } satisfies Partial<AgentLoopTerminationError>);
    expect(calls).toBe(3);
    expect(requestContexts[0]).not.toContain('<runtime_no_progress>');
    expect(requestContexts[1]).not.toContain('<runtime_no_progress>');
    expect(requestContexts[2]).toContain(RUNTIME_NO_PROGRESS_INSTRUCTION);
    expect(JSON.stringify(context.messages)).not.toContain('<runtime_no_progress>');
  });

  it('throws a typed turn-limit error when tool continuation remains pending', async () => {
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: () => {
        calls += 1;
        return providerStream(toolUseMessage(calls));
      },
    };
    const { stream } = agentLoop(
      [],
      createContext(),
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 1,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      provider,
      toolExecutor,
    );

    await expect(consume(stream)).rejects.toMatchObject({
      name: 'AgentLoopTerminationError',
      code: 'AGENT_MAX_TURNS_EXCEEDED',
      turn: 1,
      maxTurns: 1,
    } satisfies Partial<AgentLoopTerminationError>);
    expect(calls).toBe(1);
  });
});

describe('AgentLoop dynamic max tokens', () => {
  function textMessage(): AssistantMessage {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      model: TEST_MODEL.id,
      provider: TEST_MODEL.provider,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
  }

  function textStream(message: AssistantMessage): EventStream<AssistantMessageEvent, AssistantMessage> {
    const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
    void Promise.resolve().then(() => {
      stream.push({ type: 'start', partial: { ...message, content: [] } });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.complete(message);
    });
    return stream;
  }

  it('applies resolveMaxTokens on each provider call', async () => {
    const seen: Array<number | undefined> = [];
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, _context, options) => {
        seen.push(options.maxTokens);
        return textStream(textMessage());
      },
    };
    const { stream } = agentLoop(
      [],
      createContext(),
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 2,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        resolveMaxTokens: () => 12_345,
      },
      provider,
      toolExecutor,
    );

    await consume(stream);
    expect(seen).toEqual([12_345]);
  });

  it('fails closed when resolveMaxTokens cannot admit any output', async () => {
    let calls = 0;
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: () => {
        calls += 1;
        return textStream(textMessage());
      },
    };
    const { stream } = agentLoop(
      [],
      createContext(),
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        maxTurns: 2,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        resolveMaxTokens: () => null,
      },
      provider,
      toolExecutor,
    );

    await expect(consume(stream)).rejects.toThrow(/CONTEXT_CANNOT_FIT/);
    expect(calls).toBe(0);
  });
});

it('ends at a host-confirmed tool boundary without another provider request or later tool effects', async () => {
  let requests = 0;
  const execute = vi.fn(toolExecutor.execute);
  const source = toolUseMessage(1);
  source.content.push({ type: 'toolCall', id: 'later', name: 'read_file', arguments: {} });
  const provider: ProviderStrategy = {
    api: TEST_MODEL.api,
    stream: () => {
      requests++;
      return providerStream(source);
    },
  };
  const events: AgentLoopEvent[] = [];
  const handle = agentLoop(
    [],
    createContext(),
    {
      model: TEST_MODEL,
      convertToLlm: (messages) => messages as Message[],
      streamOptions: { requestPlan: TEST_REQUEST_PLAN },
    },
    provider,
    {
      execute,
      shouldEndTurnAfterToolResult: (result) => result.toolCallId === 'call-1' && !result.isError,
    },
  );
  for await (const event of handle.stream) events.push(event);
  await handle.producerCompletion;
  expect(requests).toBe(1);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(events.some((event) => event.type === 'agent_end')).toBe(true);
  const ended = events.find((event) => event.type === 'turn_end');
  expect(ended?.type === 'turn_end' && ended.toolResults?.[1].details).toMatchObject({
    reason: 'turn completed after tool',
  });
});

it('continues an incomplete runtime obligation through the request tail without persisting it', async () => {
  const requests: Context[] = [];
  let decisions = 0;
  const response = {
    ...toolUseMessage(1),
    content: [{ type: 'text' as const, text: 'done' }],
    stopReason: 'stop' as const,
  };
  const provider: ProviderStrategy = {
    api: TEST_MODEL.api,
    stream: (_model, context) => {
      requests.push(context);
      return providerStream(response);
    },
  };
  const context = createContext();
  const { stream } = agentLoop(
    [],
    context,
    {
      model: TEST_MODEL,
      convertToLlm: (messages) => messages as Message[],
      streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      beforeTerminalResponse: async () => (decisions++ === 0 ? 'Approved Task remains incomplete.' : undefined),
    },
    provider,
    toolExecutor,
  );
  await consume(stream);
  expect(requests).toHaveLength(2);
  expect(requests[1].systemPrompt).toBe(requests[0].systemPrompt);
  expect(JSON.stringify(requests[1].messages.at(-1))).toContain('Approved Task remains incomplete.');
  expect(JSON.stringify(context.messages)).not.toContain('Approved Task remains incomplete.');
});

const cleanupTaskDir = async (taskDir: string, sessionId: string) => {
  if (!existsSync(taskDir)) return;
  const relativeTask = path.relative(realpathSync(path.dirname(taskDir)), realpathSync(taskDir));
  if (relativeTask !== sessionId || lstatSync(taskDir).isSymbolicLink())
    throw new Error('Unexpected task fixture path');
  await rm(taskDir, { recursive: true, force: true });
};

/** A closing review that answers each reviewed declaration with the next scripted verdict. */
const scriptedGate = (verdicts: Array<'accept' | 'reject'>): ClosingReviewGate & { decisions: number } => {
  let pending: string | undefined;
  const gate = {
    decisions: 0,
    terminalFailure: null,
    reviews: (disposition: string) => ['completed', 'partial', 'blocked'].includes(disposition),
    noteUnreviewedDeclaration: () => undefined,
    noteConditionsChanged: () => undefined,
    acceptedIsCurrent: async () => true,
    pendingObligation: () => pending,
    decide: async (declaration: { disposition: string }): Promise<ClosingReviewDecision> => {
      gate.decisions += 1;
      const verdict = verdicts.shift()!;
      pending = verdict === 'reject' ? '# Closing Review Pending\nSettle the remaining branch.' : undefined;
      return verdict === 'accept'
        ? {
            accepted: true,
            text: `Turn completion accepted: ${declaration.disposition}.`,
            details: { verdict: 'accept', basis: 'The approved goal is answered.', reused: false },
          }
        : {
            accepted: false,
            text: `Turn completion not accepted: ${declaration.disposition}. Next action (investigate): settle the remaining branch.`,
            details: {
              verdict: 'reject',
              basis: 'One approved branch was not inspected.',
              action: { kind: 'investigate', instruction: 'Inspect the remaining branch.' },
              reused: false,
            },
          };
    },
  };
  return gate;
};

/** turn_complete exactly as the runtime assembles it, with the scripted declarations as its arguments. */
const declaringExecutor = (
  turn: TurnHandle,
  declarations: Array<{ disposition: 'partial' | 'completed'; evidenceRefs: [] }>,
  onOther?: (name: string) => Promise<void>,
) => {
  const tool = createTurnCompletionTool(turn);
  return {
    execute: async (call: { id: string; name: string; arguments: Record<string, unknown> }) => {
      if (call.name !== 'turn_complete') {
        await onOther?.(call.name);
        return toolExecutor.execute(call as never);
      }
      const result = await tool.execute(call.id, declarations.shift()! as never);
      return {
        role: 'toolResult' as const,
        toolCallId: call.id,
        toolName: call.name,
        isError: false,
        timestamp: Date.now(),
        content: result.content as ToolResultMessage['content'],
        details: result.details,
      };
    },
  };
};

const closingRun = (turn: TurnHandle, sessionId: string) =>
  ({ turnHandle: turn, executionScopeId: sessionId }) as unknown as AgentTurnRun;

it('returns a rejected partial in its own tool result so the same turn continues and ends in one reply', async () => {
  const sessionId = `completion-partial-feedback-${randomUUID()}`;
  const taskDir = resolveSessionTasksDir(sessionId);
  let approved: ReturnType<typeof snapshotTaskRequirement>[] = [];
  const registry = new TaskRegistry(new FileTaskStore(taskDir, async () => approved));
  const turn = new TurnHandle({ sessionKey: sessionId, turnId: randomUUID(), generation: 1 });
  turn.requiresApprovedGoalClosure = true;
  const gate = scriptedGate(['reject', 'accept']);
  turn.closingReview = gate;
  try {
    const task = await registry.createTask('Finish approved investigation');
    approved = [snapshotTaskRequirement(task)];
    const deadlineAt = Date.now() + 60_000;
    const first = await registry.startExecution(task.id, {
      mode: 'direct',
      budget: { toolCalls: 2, maxToolCalls: 10, deadlineAt },
    });
    await registry.settleExecution(first.id, {
      expectedGeneration: 1,
      status: 'blocked',
      result: { disposition: 'blocked', summary: 'One branch was not inspected.', outputs: {} },
    });
    const requests: Context[] = [];
    const steps = ['turn_complete', 'task_update', 'turn_complete'];
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        requests.push({ ...request, messages: [...request.messages] });
        const step = requests.length;
        if (step <= steps.length)
          return providerStream({
            ...toolUseMessage(step),
            content: [{ type: 'toolCall', id: `step-${step}`, name: steps[step - 1]!, arguments: {} }],
          });
        return providerStream({
          ...toolUseMessage(step),
          content: [{ type: 'text', text: 'Final response' }],
          stopReason: 'stop',
        });
      },
    };
    const context = createContext();
    context.runtime!.current.activeTools = ['task_update', 'turn_complete'].map((name) => ({
      name,
      description: name,
      parameters: { type: 'object' },
    }));
    const closingCheck = createApprovedGoalClosingCheck(closingRun(turn, sessionId), gate, registry);
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        beforeTerminalResponse: () => closingCheck(),
      },
      provider,
      declaringExecutor(
        turn,
        [
          { disposition: 'partial', evidenceRefs: [] },
          { disposition: 'completed', evidenceRefs: [] },
        ],
        async () => {
          const next = await registry.startExecution(task.id, { mode: 'direct' });
          expect(next.budget).toMatchObject({ toolCalls: 2, maxToolCalls: 10, deadlineAt });
          await registry.settleExecution(next.id, {
            expectedGeneration: 2,
            status: 'completed',
            result: { disposition: 'completed', summary: 'Inspected the remaining branch.', outputs: {} },
          });
        },
      ),
    );
    await consume(stream);
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('Turn completion not accepted: partial.');
    const texts = requests
      .at(-1)!
      .messages.filter(
        (message) => message.role === 'assistant' && message.content.some((block) => block.type === 'text'),
      );
    expect(texts).toHaveLength(0);
    expect(gate.decisions).toBe(2);
    expect(turn.completionDeclaration?.disposition).toBe('completed');
    expect((await registry.getTask(task.id))?.status).toBe('completed');
  } finally {
    await cleanupTaskDir(taskDir, sessionId);
  }
});

it('records a partial only once the closing review accepts it, then takes the reply', async () => {
  const sessionId = `completion-partial-accepted-${randomUUID()}`;
  const taskDir = resolveSessionTasksDir(sessionId);
  let approved: ReturnType<typeof snapshotTaskRequirement>[] = [];
  const registry = new TaskRegistry(new FileTaskStore(taskDir, async () => approved));
  const turn = new TurnHandle({ sessionKey: sessionId, turnId: randomUUID(), generation: 1 });
  turn.requiresApprovedGoalClosure = true;
  const gate = scriptedGate(['accept']);
  turn.closingReview = gate;
  try {
    const task = await registry.createTask('Finish approved investigation');
    approved = [snapshotTaskRequirement(task)];
    const requests: Context[] = [];
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        requests.push({ ...request, messages: [...request.messages] });
        if (requests.length === 1)
          return providerStream({
            ...toolUseMessage(1),
            content: [{ type: 'toolCall', id: 'declare', name: 'turn_complete', arguments: {} }],
          });
        return providerStream({
          ...toolUseMessage(requests.length),
          content: [{ type: 'text', text: 'Remaining work is blocked.' }],
          stopReason: 'stop',
        });
      },
    };
    const context = createContext();
    context.runtime!.current.activeTools = [
      { name: 'turn_complete', description: 'turn_complete', parameters: { type: 'object' } },
    ];
    const closingCheck = createApprovedGoalClosingCheck(closingRun(turn, sessionId), gate, registry);
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        beforeTerminalResponse: () => closingCheck(),
      },
      provider,
      declaringExecutor(turn, [{ disposition: 'partial', evidenceRefs: [] }]),
    );
    await consume(stream);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages.at(-1))).toContain('Turn completion accepted: partial.');
    expect(turn.completionDeclaration).toMatchObject({ disposition: 'partial' });
  } finally {
    await cleanupTaskDir(taskDir, sessionId);
  }
});

it('accepts a normal final answer when the declaration binds the exact report', { timeout: 30_000 }, async () => {
  const sessionId = `completion-reference-${randomUUID()}`;
  const { resolver, service, sessionPath } = createInvestigationHarness('rdc-final-reference-');
  const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
  try {
    writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission: 'analyzer' });
    writeDraft(service, 'checkpoint', sampleCheckpoint({ currentWorldStateId: 'ws-baseline' }), {
      mission: 'analyzer',
    });
    const evidence = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const source = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-retry'), { mission: 'analyzer' });
    const report = writeReadyReport(service, {
      mission: 'analyzer',
      source,
      claimIds: ['claim-retry'],
    });
    const independentReviews = [
      [
        { uri: source.contentUri, hash: source.contentHash },
        { uri: evidence.contentUri, hash: evidence.contentHash },
      ],
    ];
    const requests: Context[] = [];
    turn.completionDeclaration = {
      disposition: 'completed',
      evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash }],
    };
    const provider: ProviderStrategy = {
      api: TEST_MODEL.api,
      stream: (_model, request) => {
        requests.push(request);
        return providerStream({
          ...toolUseMessage(1),
          content: [{ type: 'text', text: 'Analysis complete. Read the report.' }],
          stopReason: 'stop',
        });
      },
    };
    const context = createContext();
    context.runtime!.current.activeTools = [
      { name: 'turn_complete', description: 'Declare completion', parameters: { type: 'object' } },
    ];
    const closingCheck = createApprovedGoalClosingCheck(closingRun(turn, sessionId), null);
    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        beforeTerminalResponse: (message) =>
          closingCheck(() => {
            assertMissionTurnCompletion({
              profileId: 'general',
              completionContract: 'investigation-report',
              investigationMission: 'analyzer',
              sessionId: SESSION_ID,
              service,
              independentReviews,
              evidenceRefs: turn.completionDeclaration?.evidenceRefs,
              finalAnswerText: message.content
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join(''),
            });
          }),
      },
      provider,
      toolExecutor,
    );
    await consume(stream);
    expect(requests).toHaveLength(1);
    expect(turn.completionDeclaration?.disposition).toBe('completed');
  } finally {
    const relativeSession = path.relative(realpathSync(tmpdir()), realpathSync(sessionPath));
    if (
      !relativeSession ||
      relativeSession.startsWith('..') ||
      path.isAbsolute(relativeSession) ||
      lstatSync(sessionPath).isSymbolicLink()
    )
      throw new Error('Unexpected investigation fixture path');
    await rm(sessionPath, { recursive: true, force: true });
    const taskDir = resolveSessionTasksDir(sessionId);
    if (existsSync(taskDir)) {
      const relativeTask = path.relative(realpathSync(path.dirname(taskDir)), realpathSync(taskDir));
      if (relativeTask !== sessionId || lstatSync(taskDir).isSymbolicLink())
        throw new Error('Unexpected task fixture path');
      await rm(taskDir, { recursive: true, force: true });
    }
  }
});

it('stops repeated terminal responses that leave the same obligation unchanged', async () => {
  const response = {
    ...toolUseMessage(1),
    content: [{ type: 'text' as const, text: 'done' }],
    stopReason: 'stop' as const,
  };
  let calls = 0;
  const provider: ProviderStrategy = {
    api: TEST_MODEL.api,
    stream: () => {
      calls++;
      return providerStream(response);
    },
  };
  const { stream } = agentLoop(
    [],
    createContext(),
    {
      model: TEST_MODEL,
      convertToLlm: (messages) => messages as Message[],
      streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      beforeTerminalResponse: async () => 'Approved Task remains incomplete.',
    },
    provider,
    toolExecutor,
  );
  await expect(consume(stream)).rejects.toThrow(/AGENT_NO_PROGRESS|obligation remained unchanged/);
  expect(calls).toBe(2);
});
