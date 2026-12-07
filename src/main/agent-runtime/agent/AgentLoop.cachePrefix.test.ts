import fs from 'fs';
import os from 'os';
import path from 'path';
import { expect, it } from 'vitest';
import { EventStream } from '../core/EventStream';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { composeRequest, snapshotCompositionRequest } from '../context/contextCompositionPieces';
import { promptCacheCompiler } from '../prompt/PromptCacheCompiler';
import { RequestEnvelopeBuilder } from '../prompt/RequestEnvelopeBuilder';
import { RequestSnapshotStore } from '../prompt/RequestSnapshotStore';
import * as responses from '../providers/OpenAIResponsesProvider';
import { promptCacheHeaders } from '../providers/promptCacheWire';
import { agentLoop, type AgentContext, type AgentLoopConfig } from './AgentLoop';
import type { AssistantMessage, AssistantMessageEvent, Context, Model, ToolResultMessage } from '../core/types';
import type { ProviderStrategy } from '../core/ProviderRegistry';
import type { PromptPlan } from '@shared/types/rdcRuntime';

const model: Model = {
  id: 'gpt-test',
  name: 'GPT test',
  provider: 'chatgpt-account',
  api: 'openai-responses',
  contextWindow: 400_000,
  maxTokens: 8_000,
  reasoning: false,
  vision: false,
};

const requestPlan = createTestRequestPlan({
  providerId: model.provider,
  adapterId: 'openai-responses',
  catalogRevision: 'c',
  routeRevision: 'r',
  selectedModelId: model.id,
  effectiveModelId: model.id,
  appliedBindingIds: [],
  route: { protocol: 'OpenAIResponses', baseUrl: 'https://example.test', source: 'catalog' },
  headers: {},
  bodyPatch: {},
  contextBudgetTokens: 400_000,
  contextMode: 'normal',
  contextWindowTokens: 400_000,
  activeTierId: 'default',
  fastMode: false,
  reasoningWire: {
    selection: 'off',
    control: { kind: 'none', supportsOff: true, levels: [], defaultSelection: 'off', wireProfile: { kind: 'none' } },
  },
  cachePlan: {
    enabled: true,
    mode: 'implicit-prefix',
    keyCarrier: 'session-id-and-prompt-cache-key',
    breakpointCarrier: 'provider-managed',
    telemetry: ['cached-input-tokens'],
    ttl: 'provider-managed',
  },
});

const OPAQUE_REASONING = {
  semantic: 'opaque',
  source: 'provider',
  displayLabel: 'Reasoning metadata',
  carrier: 'opaque-provider-state',
  artifactFormat: 'provider.opaque',
  artifactVersion: 'v1',
  compatibilityGroup: 'test',
  continuation: 'exact-execution',
} as const;

const segment = (id: string, content: string, stability: 'stable' | 'volatile') => ({
  id,
  kind: 'core-contract' as const,
  scope: 'builtin' as const,
  sourcePath: id,
  sourceHash: id,
  precedence: 0,
  content,
  stability,
  tokenEstimate: 1,
});
const promptPlan = {
  id: 'plan',
  segments: [
    segment('core', 'Investigate carefully.', 'stable'),
    segment('runtime:facts', 'Date: 2026-11-19', 'volatile'),
  ],
  systemPrompt: 'Investigate carefully.\n\nDate: 2026-11-19',
  totalTokenEstimate: 2,
  stablePrefix: { segmentIds: ['core'], volatileSegmentIds: ['runtime:facts'], fingerprint: 'core', tokenEstimate: 1 },
  diagnostics: [],
} as unknown as PromptPlan;

function reply(step: number, toolCall: boolean): EventStream<AssistantMessageEvent, AssistantMessage> {
  const message: AssistantMessage = {
    role: 'assistant',
    model: model.id,
    provider: model.provider,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    timestamp: step,
    content: toolCall
      ? [{ type: 'toolCall', id: `call-${step}`, name: 'read_file', arguments: { path: `f${step}` } }]
      : [{ type: 'text', text: 'done' }],
    stopReason: toolCall ? 'toolUse' : 'stop',
  };
  const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
  void Promise.resolve().then(() => {
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.complete(message);
  });
  return stream;
}

/** The order a provider builds its cached prefix from: tools, instructions, then input items. */
function canonicalItems(context: Context, promptCache: ReturnType<typeof promptCacheCompiler.compile>): string[] {
  const body = responses.buildRequestBody(model, context, { requestPlan, promptCache }) as {
    tools?: unknown;
    instructions?: string;
    input: unknown[];
  };
  return [JSON.stringify(body.tools ?? []), body.instructions ?? '', ...body.input.map((item) => JSON.stringify(item))];
}

const promptCache = promptCacheCompiler.compile({
  promptPlan,
  requestPlan,
  tools: [],
  affinityScopeId: 'sess_cache_prefix',
});

/** An investigation of five or more requests: tool calls, a runtime continuation and a changing request tail. */
async function runInvestigation(onRequest?: AgentLoopConfig['onRequest']): Promise<Context[]> {
  const requests: Context[] = [];
  let terminalChecks = 0;
  const provider: ProviderStrategy = {
    api: model.api,
    stream: (_model, context) => {
      requests.push(structuredClone(context));
      return reply(requests.length, requests.length !== 3 && requests.length !== 5);
    },
  };
  const context: AgentContext = {
    systemPrompt: promptPlan.systemPrompt,
    systemPromptSegments: promptPlan.segments,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Find the cause.' }], timestamp: 0 }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file.',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
  };
  const executor = {
    async execute(call: { id: string; name: string }): Promise<ToolResultMessage> {
      return {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text', text: `contents of ${call.id}` }],
        isError: false,
        timestamp: 0,
      };
    },
  };
  const { stream } = agentLoop(
    [],
    context,
    {
      model,
      convertToLlm: (messages) => messages as never,
      streamOptions: { requestPlan, promptCache },
      maxTurns: 6,
      resolvePermissionState: () => ({ mode: 'auto-review', revision: 3 }) as never,
      // The first terminal answer is sent back once, as a runtime continuation.
      beforeTerminalResponse: async () => (terminalChecks++ === 0 ? 'Approved check is still open.' : undefined),
      // Host status rides in the request-local tail on the first request and when it changes.
      onRequest,
      resolveRequestStatus: async () =>
        requests.length === 0 || requests.length === 2
          ? `<runtime_execution_status>\nTasks in progress: ${requests.length}.\n</runtime_execution_status>`
          : undefined,
    },
    provider,
    executor,
  );
  for await (const _event of stream) {
    /* drain */
  }

  return requests;
}

it('keeps every request a byte-identical extension of the previous one up to its request-local tail', async () => {
  const requests = await runInvestigation();
  expect(requests.length).toBeGreaterThanOrEqual(5);
  const sequences = requests.map((request) => canonicalItems(request, promptCache));
  const isTail = (item: string) =>
    item.includes('runtime_turn_budget') ||
    item.includes('runtime_execution_status') ||
    item.includes('Approved check is still open.');
  for (let index = 1; index < sequences.length; index += 1) {
    const previous = sequences[index - 1];
    const stable = isTail(previous.at(-1)!) ? previous.slice(0, -1) : previous;
    expect(sequences[index].slice(0, stable.length).join('\u0000')).toBe(stable.join('\u0000'));
  }
  expect(sequences[3].at(-1)).toContain('Approved check is still open.');
  expect(sequences[0].at(-1)).toContain('<runtime_execution_status>');
  expect(sequences[2].at(-1)).toContain('Tasks in progress: 2.');
  for (const sequence of sequences)
    expect(sequence.slice(0, -1).some((item) => item.includes('runtime_execution_status'))).toBe(false);
  expect(new Set(requests.map((request) => request.systemPrompt)).size).toBe(1);

  const body = responses.buildRequestBody(model, requests[0], { requestPlan, promptCache }) as {
    prompt_cache_key?: string;
  };
  expect(body.prompt_cache_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(promptCacheHeaders(promptCache)).toEqual({ 'session-id': body.prompt_cache_key });
  const otherScope = promptCacheCompiler.compile({
    promptPlan,
    requestPlan,
    tools: [{ name: 'more' }],
    affinityScopeId: 'sess_cache_prefix',
  });
  expect(otherScope.requestKey).toBe(promptCache.requestKey);
  expect(
    promptCacheCompiler.compile({ promptPlan, requestPlan, tools: [], affinityScopeId: 'sess_other' }).requestKey,
  ).not.toBe(promptCache.requestKey);
  expect(promptCacheCompiler.compile({ promptPlan, requestPlan, tools: [] }).enabled).toBe(false);
});

it('sends the same bytes when every request is stored and composed for its context report', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-cache-prefix-'));
  const store = new RequestSnapshotStore(root);
  try {
    const stored = await runInvestigation(async ({ context }) => {
      const snapshot = new RequestEnvelopeBuilder().build({
        promptPlan,
        sessionId: 'sess_cache_prefix',
        turnId: 'turn',
        callIndex: store.nextCallIndex('sess_cache_prefix', 'turn'),
        route: { providerId: model.provider, modelId: model.id, protocol: 'OpenAIResponses' },
        requestPlan,
        messages: context.messages,
        tools: context.tools ?? [],
        controls: {},
        reasoning: OPAQUE_REASONING,
        cache: promptCache,
        composition: { deferredTools: [], delegates: [] },
      });
      store.write(snapshot);
      composeRequest(snapshotCompositionRequest(snapshot));
      return snapshot.id;
    });
    const plain = await runInvestigation();
    expect(store.nextCallIndex('sess_cache_prefix', 'turn')).toBe(stored.length + 1);
    expect(stored.map((request) => canonicalItems(request, promptCache))).toEqual(
      plain.map((request) => canonicalItems(request, promptCache)),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
