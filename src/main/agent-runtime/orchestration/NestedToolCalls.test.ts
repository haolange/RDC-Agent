/** tool_script through the real executor: the calls a script makes are gated and recorded like the model's own. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { toolScriptTool } from '../tools/primitives/ToolScriptTool';
import { agentLoop } from '../agent/AgentLoop';
import { convertAgentMessagesToLlm } from '../agent/ContextManager';
import { EventStream } from '../core/EventStream';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import {
  createDelegatedProjectionState,
  projectDelegatedEvent,
  type TracedEvent,
} from '../workTrace/DelegatedWorkProjection';
import { runNestedToolCall } from './NestedToolCalls';
import { ToolExecutorFactory } from './ToolExecutorFactory';
import type { AgentTool, AgentToolSpec } from '../agent/AgentTool';
import type { AgentSlotRegistry } from './AgentSlotRegistry';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import type { AgentEvent } from '@shared/types/agentRuntime';
import type { AssistantMessage, AssistantMessageEvent, Message, Model } from '../core/types';
import type { ProviderStrategy } from '../core/ProviderRegistry';

const { root, approve } = vi.hoisted(() => ({
  root: `${process.env.TMPDIR ?? '/tmp'}/tool-script-test-${process.pid}`,
  approve: vi.fn(async () => true),
}));

vi.mock('electron', () => ({
  app: { getPath: () => root, getAppPath: () => process.cwd() },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    agentDefinitions: () => [],
    snapshot: () => ({
      revision: 1,
      user: { agentRuntime: { permissions: { mode: 'default' } }, appearance: { language: 'en' } },
    }),
  },
}));
vi.mock('../../hooks/HookEngine', () => ({
  hookEngine: { load: vi.fn(), hasMatchingHooks: () => false, run: async () => ({ continue: true }) },
}));
vi.mock('../../runtime/AuditLog', async (original) => ({
  ...(await original<typeof import('../../runtime/AuditLog')>()),
  auditLog: { record: vi.fn() },
}));
vi.mock('../../runtime/LifecycleLedger', () => ({ lifecycleLedger: { record: vi.fn() } }));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: {
    readSession: () => ({ sessionPath: `${root}/session` }),
    getSessionAttachmentsDir: () => `${root}/attachments`,
    getSessionArtifactsDir: () => `${root}/session/session-artifacts`,
  },
}));
vi.mock('../permissions/AgentPermissionPolicy', () => ({
  agentPermissionPolicyService: {
    evaluate: (input: { toolCall: { name: string } }) => ({
      action: input.toolCall.name === 'guarded' ? 'ask_user' : 'allow',
      risk: 'low',
      reason: 'test',
      temporaryPathRoots: [],
    }),
  },
}));
vi.mock('../permissions/AgentToolApprovalRequestService', () => ({
  agentToolApprovalRequestService: { request: approve },
}));

const spec = (extra: Partial<AgentToolSpec> = {}): AgentToolSpec => ({
  concurrency: 'exclusive',
  isReadOnly: false,
  isDestructive: false,
  ...extra,
});
const fake = (name: string, extra: Partial<AgentToolSpec>, execute: AgentTool['execute']): AgentTool => ({
  name,
  label: name,
  description: name,
  parameters: { type: 'object', properties: {} },
  spec: spec(extra),
  execute,
});
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

const BIG = 'x'.repeat(200_000);
let active = 0;
let peak = 0;
const executed: string[] = [];
const tools = [
  toolScriptTool as unknown as AgentTool,
  fake('probe', {}, async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return { ...text('probed'), structuredData: { eventId: 7 } };
  }),
  fake('big', {}, async () => text(BIG)),
  fake('picture', {}, async () => ({ content: [{ type: 'image' as const, data: 'aGVsbG8=', mimeType: 'image/png' }] })),
  fake('guarded', {}, async () => {
    executed.push('guarded');
    return text('ran');
  }),
  fake('delegate', { dispatchesSubagent: true }, async () => {
    executed.push('delegate');
    return text('ran');
  }),
  fake('unlisted', {}, async () => {
    executed.push('unlisted');
    return text('ran');
  }),
];
const allowed = ['tool_script', 'probe', 'big', 'picture', 'guarded', 'delegate'];

const events: AgentEvent[] = [];
function createExecutor() {
  const factory = new ToolExecutorFactory({
    slots: { getSlot: () => null } as unknown as AgentSlotRegistry,
    deferredActivation: { activate: vi.fn() } as unknown as DeferredToolActivationTracker,
    activeTurns: { getActiveTurn: () => null },
    tools: {
      resolveRuntimeTools: () => ({
        toolMap: new Map(tools.map((tool) => [tool.name, tool])),
        definitions: [],
        deferredDefinitions: [],
      }),
    },
    toolPolicy: {
      isAllowedForRuntime: (_agent: string, name: string) => allowed.includes(name),
      matchesToolAllowlist: (name: string) => allowed.includes(name),
    },
  });
  const executor = factory.createToolExecutor('general', allowed, 'session-a', {
    sessionId: 'session-a',
    turnId: 'turn-1',
    eventContext: { sessionId: 'session-a', turnId: 'turn-1' },
    onEvent: (event: AgentEvent) => events.push(event),
    effectivePlan: {
      toolAllowlist: allowed,
      routeCapability: { visionInputMode: 'disabled' },
      permissionConstraints: {
        readableRoots: [],
        writableRoots: [],
        allowedCommandPrefixes: [],
        deniedCommandPrefixes: [],
      },
    },
  } as never);
  return executor;
}
function runScript(code: string) {
  return createExecutor().execute({
    type: 'toolCall',
    id: 'script-1',
    name: 'tool_script',
    arguments: { code, description: 'test' },
  });
}
/** A provider that runs one scripted call and then answers from what it was given. */
async function runLoop(code: string) {
  const seen: Message[][] = [];
  const model = { id: 'faux', provider: 'faux', api: 'faux', contextWindow: 128_000, maxTokens: 4_096 } as Model;
  const reply = (content: AssistantMessage['content'], stopReason: 'toolUse' | 'stop'): AssistantMessage => ({
    role: 'assistant',
    content,
    model: model.id,
    provider: model.provider,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stopReason,
    timestamp: Date.now(),
  });
  const provider: ProviderStrategy = {
    api: model.api,
    stream: (_model, context) => {
      seen.push(context.messages);
      const message =
        seen.length === 1
          ? reply(
              [{ type: 'toolCall', id: 'script-1', name: 'tool_script', arguments: { code, description: 'e2e' } }],
              'toolUse',
            )
          : reply([{ type: 'text', text: 'done' }], 'stop');
      const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
      void Promise.resolve().then(() => {
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.complete(message);
      });
      return stream;
    },
  };
  const { stream } = agentLoop(
    [],
    {
      systemPrompt: '',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: Date.now() }],
      tools: [],
      runtime: { current: { revision: 1, activeTools: [], activatedDeferredTools: new Set<string>() } },
    },
    {
      model,
      convertToLlm: convertAgentMessagesToLlm,
      maxTurns: 3,
      streamOptions: {
        requestPlan: createTestRequestPlan({
          providerId: model.provider,
          adapterId: 'openai-compatible',
          catalogRevision: 'test',
          routeRevision: 'test',
          selectedModelId: model.id,
          effectiveModelId: model.id,
          appliedBindingIds: [],
          route: { protocol: 'OpenAICompatibleChatCompletions', baseUrl: 'https://example.test', source: 'catalog' },
          headers: {},
          bodyPatch: {},
          contextBudgetTokens: model.contextWindow,
          contextMode: 'normal',
          contextWindowTokens: model.contextWindow,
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
        }),
      },
    },
    provider,
    createExecutor(),
  );
  for await (const _event of stream) {
    // Drain so terminal errors surface.
  }
  return seen;
}

const modelText = (message: Awaited<ReturnType<typeof runScript>>) => JSON.stringify(message.content);

beforeEach(() => {
  fs.mkdirSync(path.join(root, 'session'), { recursive: true });
  runtimePermissionStateService.initialize('default');
  runtimePermissionStateService.commitMode('default');
  events.length = 0;
  executed.length = 0;
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('nested tool calls of tool_script', () => {
  it('through the agent loop, the next request carries the script output and none of the nested results', async () => {
    const seen = await runLoop(
      `const sizes = [];\nfor (let i = 0; i < 3; i++) sizes.push((await tools.call('big', {})).text.length);\nprint('total', sizes.reduce((a, b) => a + b));`,
    );
    expect(seen).toHaveLength(2);
    const results = seen[1]!.filter((message) => message.role === 'toolResult');
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results)).toContain('total 600000');
    expect(JSON.stringify(seen[1]).length).toBeLessThan(4_000);
  });

  it('records each nested call and its result on its own result, outside what the model reads', async () => {
    const result = await runScript(
      `await tools.call('probe', {});\nawait tools.call('unlisted', {}).catch(() => {});\nawait tools.call('picture', {});`,
    );
    expect(result.nestedExchanges).toMatchObject([
      {
        call: { id: 'script-1.1', name: 'probe' },
        result: { toolCallId: 'script-1.1', toolName: 'probe', isError: false, content: [{ text: 'probed' }] },
      },
      {
        call: { id: 'script-1.2', name: 'unlisted' },
        result: { toolName: 'unlisted', isError: true, details: { code: expect.any(String) } },
      },
      {
        call: { id: 'script-1.3' },
        result: {
          content: expect.arrayContaining([
            { type: 'text', text: expect.stringMatching(/^\[image image\/png sha256:/) },
          ]),
        },
      },
    ]);
    expect(JSON.stringify(result.nestedExchanges)).not.toContain('"type":"image"');
    expect(modelText(result)).not.toContain('probed');
    expect(JSON.stringify(result.details)).not.toContain('probed');
    expect(JSON.stringify(convertAgentMessagesToLlm([result]))).not.toContain('probed');
  });

  it('records its calls under the script call in the work process', async () => {
    await runScript(`await tools.call('probe', {})`);
    let state = createDelegatedProjectionState();
    for (const event of events) state = projectDelegatedEvent(state, event as TracedEvent);
    const { trace } = state;
    expect(trace.blocks.flatMap((block) => block.toolCalls)).toMatchObject([
      { id: 'script-1.1', parentToolCallId: 'script-1', toolName: 'probe', status: 'complete' },
    ]);
  });

  it('hands the script the whole result while the model sees only what it returns', async () => {
    const result = await runScript(`const r = await tools.call('big', {}); return r.text.length;`);
    expect(result.isError, modelText(result)).not.toBe(true);
    expect(modelText(result)).toContain('200000');
    expect(modelText(result).length).toBeLessThan(2_000);
    const completed = events.find((event) => event.type === 'tool.completed');
    expect(JSON.stringify(completed).length).toBeLessThan(BIG.length);
    expect(events.find((event) => event.type === 'tool.nested_requested')?.payload).toMatchObject({
      toolCallId: 'script-1.1',
      parentToolCallId: 'script-1',
      toolName: 'big',
    });
  });

  it('runs parallel calls of an exclusive tool one at a time without deadlocking, with their data', async () => {
    const result = await runScript(
      `const all = await Promise.all([1,2,3,4].map(() => tools.call('probe', {}))); return all.map(r => r.data.eventId);`,
    );
    expect(modelText(result)).toContain('[4 tool calls · 0 failed');
    expect(peak).toBe(1);
  });

  it('tells both the script and the model that the host had to recover the replay', async () => {
    const runtimeRecovery = {
      status: 'rebuilt',
      receipt: { uri: 'session://receipts/recovery.json', expectedHash: 'a'.repeat(64) },
      current: { inputId: 'input_frame', deviceId: 'local', eventId: 46 },
      newBaselineRequired: true,
    };
    const outcome = await runNestedToolCall({
      scope: { tools: new Map(), nestedExchanges: new Map(), sessionId: 's' } as never,
      activeTurns: { getActiveTurn: () => null },
      request: { parentToolCallId: 'script-1', toolCallId: 'script-1.1', toolName: 'gpu', args: {} },
      signal: undefined,
      execute: async (toolCall, _signal, _update, _start, onRawResult) => {
        onRawResult(text('native result'));
        const content = [...text('presented').content, ...text(JSON.stringify({ runtimeRecovery })).content];
        return {
          role: 'toolResult',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content,
          details: { runtimeRecovery },
          isError: false,
          timestamp: 1,
        };
      },
    });
    expect(outcome).toMatchObject({
      ok: true,
      runtimeRecovery,
      value: { text: `native result\n${JSON.stringify({ runtimeRecovery })}` },
    });
    const result = await toolScriptTool.execute(
      'script-1',
      { code: `await tools.call('gpu', {});`, description: 'test' },
      undefined,
      undefined,
      { nestedToolCall: async () => outcome } as never,
    );
    expect(JSON.stringify(result.content)).toContain('Call script-1.1 left the replay unusable');
    expect(modelText(result as never)).toContain('newBaselineRequired');
  });

  it('rejects a denied approval in the script without running the tool', async () => {
    approve.mockResolvedValueOnce(false);
    const result = await runScript(`try { await tools.call('guarded', {}) } catch (e) { return 'caught ' + e.code }`);
    expect(modelText(result)).toContain('caught USER_DENIED');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(executed).toEqual([]);
  });

  it('refuses orchestrating tools, itself included, and tools the turn does not have', async () => {
    const result = await runScript(`const codes = [];
for (const [id, args] of [['delegate', {}], ['tool_script', { code: '1', description: 'd' }], ['unlisted', {}]]) {
  try { await tools.call(id, args) } catch (e) { codes.push(e.code) }
}
return codes;`);
    const output = modelText(result);
    expect(output.match(/TOOL_SCRIPT_TOOL_FORBIDDEN/g)).toHaveLength(2);
    expect(output).toContain('3 failed');
    expect(executed).toEqual([]);
  });
});
