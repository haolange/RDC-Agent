import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFailClosedProviderContracts } from '@shared/provider-catalog/providerContracts';
import { agentLoop, type AgentContext } from '../agent/AgentLoop';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { AzureOpenAIResponsesProvider } from './AzureOpenAIResponsesProvider';
import * as azureTesting from './AzureOpenAIResponsesProvider';
import { BedrockConverseProvider } from './BedrockConverseProvider';
import { GeminiProvider, toGeminiContents } from './GeminiProvider';
import { MistralProvider } from './MistralProvider';
import { OllamaProvider } from './OllamaProvider';
import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';
import { OpenAIResponsesProvider } from './OpenAIResponsesProvider';
import * as openaiTesting from './OpenAIResponsesProvider';
import type { Message } from '../core/types';
import type { AssistantMessage, Context, Model } from '../core/types';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { ProviderAdapterId } from '@shared/provider-catalog/implementationRegistry';
import type { LlmProviderProtocol } from '@shared/types/settings';
import type { ProviderContractBundle } from '@shared/provider-catalog/modelManifestSchema';

const context: Context = {
  systemPrompt: 'Stay precise.',
  messages: [{ role: 'user', content: 'Think then answer.', timestamp: 1 }],
};

function model(api: Model['api']): Model {
  return {
    id: 'fixture-model',
    name: 'Fixture model',
    provider: 'fixture',
    api,
    contextWindow: 128_000,
    maxTokens: 4096,
    reasoning: true,
    vision: false,
  };
}

function responsesContracts(): ProviderContractBundle {
  const fallback = createFailClosedProviderContracts('OpenAIResponses');
  return {
    ...fallback,
    protocolDialect: 'OpenAIResponses',
    protocolVersion: '2026-01-01',
    compatibilityGroup: 'openai:OpenAIResponses',
    reasoning: {
      semantic: 'summary',
      source: 'openai-responses-summary',
      displayLabel: 'Reasoning summary',
      carrier: 'reasoning-item',
      artifactFormat: 'openai.responses.reasoning',
      artifactVersion: 'v1',
      compatibilityGroup: 'openai:OpenAIResponses',
      continuation: 'exact-execution',
      projectionSources: { summary: 'openai-responses-summary', opaque: 'openai-responses-encrypted' },
    },
    toolLoop: {
      artifactPolicy: 'preserve-exact',
      artifactScope: 'tool-call-turn',
      ordering: 'provider-native',
      modelSwitch: 'pin-until-terminal',
    },
  };
}

function plan(
  providerId: string,
  adapterId: ProviderAdapterId,
  protocol: LlmProviderProtocol,
  baseUrl: string,
  contracts?: ProviderContractBundle,
): RequestPlan {
  return createTestRequestPlan({
    providerId,
    adapterId,
    catalogRevision: 'stream-channel-identity',
    routeRevision: `${adapterId}-stream-channels`,
    selectedModelId: 'fixture-model',
    effectiveModelId: 'fixture-model',
    appliedBindingIds: [],
    route: { protocol, baseUrl, source: 'catalog', ...(contracts ? { contracts } : {}) },
    ...(contracts ? { contracts } : {}),
    headers: {},
    bodyPatch: {},
    contextBudgetTokens: 128_000,
    contextMode: 'normal',
    contextWindowTokens: 128_000,
    activeTierId: 'default',
    fastMode: false,
    reasoningWire: {
      selection: 'high',
      control: {
        kind: 'levels',
        supportsOff: true,
        levels: ['low', 'high'],
        defaultSelection: 'high',
        wireProfile: { kind: 'openai-responses', on: 'high', levels: { low: 'low', high: 'high' } },
      },
    },
  });
}

function sse(...events: Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function jsonl(...rows: Record<string, unknown>[]): Response {
  return new Response(rows.map((row) => JSON.stringify(row)).join('\n'), {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

function thinkingBlocks(message: AssistantMessage) {
  return message.content.filter((block) => block.type === 'thinking');
}

function textBlocks(message: AssistantMessage) {
  return message.content.filter((block) => block.type === 'text');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('round-trips Gemini call ids for same-name tools while keeping synthetic ids local', async () => {
  const requestPlan = plan(
    'google-ai-studio',
    'google-gemini',
    'GoogleGemini',
    'https://generativelanguage.googleapis.com',
  );
  const parts = ['first', 'second', undefined].map((id) => ({ functionCall: { id, name: 'read', args: {} } }));
  vi.stubGlobal('fetch', async () => sse({ candidates: [{ content: { parts }, finishReason: 'STOP' }] }));
  const message = await new GeminiProvider({ apiKey: 'fixture' })
    .stream(model('google-gemini'), context, { requestPlan })
    .result();
  const calls = message.content.filter((block) => block.type === 'toolCall');
  expect(calls.map((call) => call.id)).toEqual(['first', 'second', expect.any(String)]);
  const results: Message[] = calls.reverse().map((call) => ({
    role: 'toolResult',
    toolName: call.name,
    toolCallId: call.id,
    content: [],
    isError: false,
    timestamp: 2,
  }));
  const replay = toGeminiContents({ messages: [message, ...results] }, requestPlan);
  expect(replay.contents[0]?.parts).toEqual(parts);
  expect(replay.contents.slice(1).map((entry) => entry.parts[0]?.functionResponse)).toEqual(
    [undefined, 'second', 'first'].map((id) => ({ id, name: 'read', response: { content: '' } })),
  );
});

it('preserves a mid-stream error even after partial Chat output', async () => {
  vi.stubGlobal('fetch', async () =>
    sse(
      { choices: [{ delta: { content: 'partial' } }] },
      { error: { code: 502, message: 'upstream disconnected' }, choices: [{ finish_reason: 'error' }] },
    ),
  );
  const stream = new OpenAICompatibleProvider({ apiKey: 'fixture', baseUrl: 'https://example.test/v1' }).stream(
    model('openai-completions'),
    context,
    { requestPlan: plan('openai', 'openai-compatible', 'OpenAICompatibleChatCompletions', 'https://example.test/v1') },
  );
  await expect(stream.result()).rejects.toMatchObject({
    wireCode: '502',
    message: expect.stringContaining('upstream disconnected'),
  });
});
describe('OpenAI Responses item-scoped stream channels', () => {
  const requestPlan = plan(
    'openai',
    'openai-responses',
    'OpenAIResponses',
    'https://api.openai.com/v1',
    responsesContracts(),
  );

  it.each(['same', 'arguments', 'item', 'response'])('checks %s snapshot before dispatch over HTTP', async (stage) => {
    const item = { type: 'function_call', id: 'fc', call_id: 'call_real', name: 'inspect' };
    const args = '{"path":"A","index":1}';
    const snapshot = (at: string) => (stage === at ? '{"path":"B","index":1}' : '{ "index": 1, "path": "A" }');
    const other = { ...item, id: 'fc_other', call_id: 'call_other', arguments: args };
    const batch = stage === 'response' ? [other] : [];
    const frames = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', item_id: item.id, arguments: snapshot('arguments') },
      { type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: snapshot('item') } },
      ...batch.map((item) => ({ type: 'response.output_item.done', output_index: 1, item })),
      {
        type: 'response.completed',
        response: { status: 'completed', output: [{ ...item, arguments: snapshot('response') }, ...batch] },
      },
    ];
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of frames) response.write('data: ' + JSON.stringify(event) + '\n\n');
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      const provider = new OpenAIResponsesProvider({
        baseUrl: 'http://127.0.0.1:' + address.port,
        allowAnonymous: true,
      });
      const state: AgentContext = { messages: [] };
      const calls: unknown[] = [];
      const { stream, producerCompletion } = agentLoop(
        [{ role: 'user', content: 'inspect', timestamp: 1 }],
        state,
        {
          model: model('openai-responses'),
          convertToLlm: (messages) => messages as Message[],
          maxTurns: 2,
          streamOptions: { requestPlan },
        },
        provider,
        {
          shouldEndTurnAfterToolResult: () => true,
          async execute(call) {
            calls.push(call.arguments);
            return {
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              timestamp: Date.now(),
            };
          },
        },
      );
      const delivered: unknown[] = [];
      const drain = async () => {
        for await (const event of stream)
          if (event.type === 'message_end' && event.message.role === 'assistant') delivered.push(event.message);
      };
      if (stage === 'same') await drain();
      else await expect(drain()).rejects.toMatchObject({ code: 'PROVIDER_STREAM_MALFORMED_FRAME' });
      await producerCompletion;
      expect(calls).toEqual(stage === 'same' ? [{ path: 'A', index: 1 }] : []);
      if (stage !== 'same') {
        expect(delivered).toEqual([]);
        expect(state.messages.some((message) => message.role === 'assistant')).toBe(false);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reconciles Responses content by item and part through the terminal snapshot', async () => {
    const first = { type: 'message', id: 'm', content: [{ type: 'output_text', text: 'AB' }] };
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.reasoning_text.delta', output_index: 0, item_id: 'r', delta: 'first' },
        { type: 'response.reasoning_text.done', output_index: 1, item_id: 's', text: 'second' },
        { type: 'response.output_text.delta', output_index: 2, item_id: 'm', delta: 'A' },
        { type: 'response.output_text.done', output_index: 2, item_id: 'm', text: 'AB' },
        { type: 'response.output_item.done', output_index: 2, item: first },
        {
          type: 'response.completed',
          response: {
            output: [
              { type: 'reasoning', id: 'r' },
              { type: 'reasoning', id: 's' },
              first,
              { type: 'message', id: 'n', content: [{ type: 'output_text', text: 'C' }] },
            ],
          },
        },
      ),
    );
    const message = await new OpenAIResponsesProvider({ apiKey: 'fixture' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    expect(textBlocks(message).map((block) => block.text)).toEqual(['AB', 'C']);
    expect(thinkingBlocks(message).map((block) => block.text)).toEqual(['first', 'second']);
  });

  it('rejects a terminal text snapshot that contradicts streamed text', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm', delta: 'A' },
        {
          type: 'response.completed',
          response: { output: [{ type: 'message', id: 'm', content: [{ type: 'output_text', text: 'X' }] }] },
        },
      ),
    );
    await expect(
      new OpenAIResponsesProvider({ apiKey: 'fixture' })
        .stream(model('openai-responses'), context, { requestPlan })
        .result(),
    ).rejects.toMatchObject({ code: 'PROVIDER_STREAM_MALFORMED_FRAME' });
  });

  it('settles provisional answer text as commentary before a tool call and replays only the settled phase', async () => {
    const messageItem = { type: 'message', id: 'm1', phase: 'commentary' };
    const tool = { type: 'function_call', id: 't1', call_id: 'call1', name: 'search', arguments: '{}' };
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: { ...messageItem, phase: 'final_answer' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Checking.' },
        { type: 'response.output_item.done', output_index: 0, item: messageItem },
        { type: 'response.output_item.done', output_index: 1, item: tool },
        { type: 'response.completed', response: { status: 'completed', output: [messageItem, tool] } },
      ),
    );
    const stream = new OpenAIResponsesProvider({ apiKey: 'secret' }).stream(model('openai-responses'), context, {
      requestPlan,
    });
    const phases = [];
    for await (const event of stream) {
      if (event.type === 'text_delta' || event.type === 'text_end') phases.push([event.type, event.phase]);
    }
    expect(phases).toEqual([
      ['text_delta', undefined],
      ['text_end', 'commentary'],
    ]);
    const message = await stream.result();
    expect(message.stopReason).toBe('toolUse');
    expect(openaiTesting.toResponsesInput({ messages: [message] }, requestPlan)[0]).toMatchObject({
      type: 'message',
      content: 'Checking.',
      phase: 'commentary',
    });
  });

  it('reports contradictory completion records as a protocol failure', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Checking.' },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'message', id: 'm1', phase: 'commentary' },
        },
        { type: 'response.completed', response: { output: [{ type: 'message', id: 'm1', phase: 'final_answer' }] } },
      ),
    );
    const stream = new OpenAIResponsesProvider({ apiKey: 'secret' }).stream(model('openai-responses'), context, {
      requestPlan,
    });
    await expect(stream.result()).rejects.toMatchObject({
      name: 'ProviderStreamProtocolError',
      code: 'PROVIDER_STREAM_MALFORMED_FRAME',
    });
  });

  it('retains a phase announced only at item completion and replays separate text items', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Checking.' },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'message', id: 'm1', phase: 'commentary' },
        },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { type: 'message', id: 'm2', phase: 'final_answer' },
        },
        { type: 'response.output_text.delta', output_index: 1, item_id: 'm2', delta: 'Done.' },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { type: 'message', id: 'm2', phase: 'final_answer' },
        },
        { type: 'response.completed', response: { id: 'resp', status: 'completed' } },
      ),
    );
    const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    expect(textBlocks(message)).toMatchObject([
      { text: 'Checking.', phase: 'commentary' },
      { text: 'Done.', phase: 'final_answer' },
    ]);
    const replay = openaiTesting.toResponsesInput({ messages: [message] }, requestPlan);
    expect(replay).toEqual([
      { type: 'message', role: 'assistant', content: 'Checking.', phase: 'commentary' },
      { type: 'message', role: 'assistant', content: 'Done.', phase: 'final_answer' },
    ]);
  });

  it('keeps one reasoning item open across multiple summary parts', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          delta: 'first',
        },
        { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: 'rs_1', summary_index: 0 },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 1,
          delta: 'second',
        },
        { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: 'rs_1', summary_index: 1 },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1' } },
        { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: 'Hello' },
        { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_1' } },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            output: [
              { type: 'reasoning', id: 'rs_1' },
              { type: 'message', id: 'msg_1' },
            ],
          },
        },
      ),
    );

    const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    expect(thinkingBlocks(message)).toHaveLength(1);
    expect(thinkingBlocks(message)[0]).toMatchObject({ text: 'first\n\nsecond' });
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'Hello' })]);
  });

  it.each([
    [
      'only a text-done event',
      [
        {
          type: 'response.reasoning_summary_text.done',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          text: '**Locating images** Listing the project.',
        },
      ],
      { type: 'reasoning', id: 'rs_1' },
      '**Locating images** Listing the project.',
    ],
    [
      'only part-done events',
      [
        {
          type: 'response.reasoning_summary_part.added',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        },
        {
          type: 'response.reasoning_summary_part.done',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          part: { type: 'summary_text', text: 'first' },
        },
        {
          type: 'response.reasoning_summary_part.done',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 1,
          part: { type: 'summary_text', text: 'second' },
        },
      ],
      { type: 'reasoning', id: 'rs_1' },
      'first\n\nsecond',
    ],
    [
      'only the finished item summary',
      [],
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [
          { type: 'summary_text', text: 'first' },
          { type: 'summary_text', text: 'second' },
        ],
      },
      'first\n\nsecond',
    ],
    [
      'a truncated stream completed by text-done',
      [
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          delta: '**Locating images**',
        },
        {
          type: 'response.reasoning_summary_text.done',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          text: '**Locating images**\n\nListing the project.',
        },
      ],
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: '**Locating images**\n\nListing the project.' }],
      },
      '**Locating images**\n\nListing the project.',
    ],
  ] as const)(
    'keeps the whole reasoning summary when it arrives through %s',
    async (_label, reasoningEvents, finishedItem, expected) => {
      vi.stubGlobal('fetch', async () =>
        sse(
          { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
          ...reasoningEvents,
          { type: 'response.output_item.done', output_index: 0, item: finishedItem },
          { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1' } },
          { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: 'Hello' },
          { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_1' } },
          {
            type: 'response.completed',
            response: { id: 'resp_1', status: 'completed', output: [finishedItem, { type: 'message', id: 'msg_1' }] },
          },
        ),
      );
      const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
        .stream(model('openai-responses'), context, { requestPlan })
        .result();
      expect(thinkingBlocks(message)).toEqual([expect.objectContaining({ text: expected })]);
      expect(message.execution?.reasoningEvents?.summaryParts.every((part) => part.completedChars !== undefined)).toBe(
        true,
      );
      expect(JSON.stringify(message.execution?.reasoningEvents)).not.toContain('Listing');
    },
  );

  it('assigns distinct refs to two reasoning items and replays each continuation once', async () => {
    const firstItem = { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' };
    const secondItem = { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc_2' };
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: firstItem },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          delta: 'one',
        },
        { type: 'response.output_item.done', output_index: 0, item: firstItem },
        { type: 'response.output_item.added', output_index: 1, item: secondItem },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 1,
          item_id: 'rs_2',
          summary_index: 0,
          delta: 'two',
        },
        { type: 'response.output_item.done', output_index: 1, item: secondItem },
        {
          type: 'response.completed',
          response: { id: 'resp_1', status: 'completed', output: [firstItem, secondItem] },
        },
      ),
    );

    const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    const thinking = thinkingBlocks(message);
    expect(thinking).toHaveLength(2);
    expect(thinking[0]?.providerOutputRef?.providerBlockKey).toBe('output:reasoning:0');
    expect(thinking[1]?.providerOutputRef?.providerBlockKey).toBe('output:reasoning:1');
    expect(thinking[0]?.providerOutputRef?.providerBlockKey).not.toBe(thinking[1]?.providerOutputRef?.providerBlockKey);

    const replay = openaiTesting.toResponsesInput(
      {
        messages: [
          { role: 'user', content: 'Think then answer.', timestamp: 1 },
          {
            ...message,
            content: [...message.content, { type: 'toolCall', id: 'call_1', name: 'lookup', arguments: { id: 1 } }],
          },
          {
            role: 'toolResult',
            toolCallId: 'call_1',
            toolName: 'lookup',
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            timestamp: 2,
          },
        ],
      },
      requestPlan,
    );
    expect(
      replay.filter((item) => item && typeof item === 'object' && (item as { id?: string }).id === 'rs_1'),
    ).toHaveLength(1);
    expect(
      replay.filter((item) => item && typeof item === 'object' && (item as { id?: string }).id === 'rs_2'),
    ).toHaveLength(1);
  });

  it('keeps one message item open across two output_text parts', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'Hello' },
        { type: 'response.output_text.done', output_index: 0, item_id: 'msg_1', content_index: 0 },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 1, delta: 'World' },
        { type: 'response.output_text.done', output_index: 0, item_id: 'msg_1', content_index: 1 },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1' } },
        {
          type: 'response.completed',
          response: { id: 'resp_1', status: 'completed', output: [{ type: 'message', id: 'msg_1' }] },
        },
      ),
    );

    const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'HelloWorld' })]);
  });

  it('opens a new reasoning block after a tool call', async () => {
    const firstItem = { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' };
    const secondItem = { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc_2' };
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: firstItem },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          delta: 'before',
        },
        { type: 'response.output_item.done', output_index: 0, item: firstItem },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup' },
        },
        { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"id":1}' },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"id":1}' },
        },
        { type: 'response.output_item.added', output_index: 2, item: secondItem },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 2,
          item_id: 'rs_2',
          summary_index: 0,
          delta: 'after',
        },
        { type: 'response.output_item.done', output_index: 2, item: secondItem },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            output: [
              firstItem,
              { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"id":1}' },
              secondItem,
            ],
          },
        },
      ),
    );

    const message = await new OpenAIResponsesProvider({ apiKey: 'secret' })
      .stream(model('openai-responses'), context, { requestPlan })
      .result();
    expect(thinkingBlocks(message).map((block) => block.providerOutputRef?.providerBlockKey)).toEqual([
      'output:reasoning:0',
      'output:reasoning:2',
    ]);
    expect(message.content.some((block) => block.type === 'toolCall' && block.id === 'call_1')).toBe(true);
  });
});

describe('Azure OpenAI Responses item-scoped stream channels', () => {
  const requestPlan = plan(
    'azure',
    'azure-openai-responses',
    'AzureOpenAIResponses',
    'https://azure.test',
    responsesContracts(),
  );

  it.each(['commentary', undefined])('uses the terminal phase %s or retains the only declared phase', async (phase) => {
    const item = { type: 'message', id: 'm1' };
    vi.stubGlobal('fetch', async () =>
      sse(
        { type: 'response.output_item.added', output_index: 0, item: { ...item, phase: 'final_answer' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Text.' },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { output: [{ ...item, phase }] } },
      ),
    );
    const message = await new AzureOpenAIResponsesProvider({ baseUrl: 'https://azure.test', apiKey: 'secret' })
      .stream(model('azure-openai-responses'), context, { requestPlan })
      .result();
    expect(textBlocks(message)).toMatchObject([{ text: 'Text.', phase: phase ?? 'final_answer' }]);
  });

  it('accepts a second summary part on the same reasoning item', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' },
        },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 0,
          delta: 'first',
        },
        { type: 'response.reasoning_summary_text.done', output_index: 0, item_id: 'rs_1', summary_index: 0 },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_1',
          summary_index: 1,
          delta: 'second',
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            output: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_1' }],
          },
        },
      ),
    );

    const message = await new AzureOpenAIResponsesProvider({ baseUrl: 'https://azure.test', apiKey: 'secret' })
      .stream(model('azure-openai-responses'), context, { requestPlan })
      .result();
    expect(thinkingBlocks(message)).toHaveLength(1);
    expect(thinkingBlocks(message)[0]).toMatchObject({ text: 'first\n\nsecond' });

    const replay = azureTesting.toResponsesInput(
      {
        messages: [
          { role: 'user', content: 'Think then answer.', timestamp: 1 },
          {
            ...message,
            content: [...message.content, { type: 'toolCall', id: 'call_1', name: 'lookup', arguments: { id: 1 } }],
          },
        ],
      },
      requestPlan,
    );
    expect(
      replay.filter((item) => item && typeof item === 'object' && (item as { id?: string }).id === 'rs_1'),
    ).toHaveLength(1);
  });
});

describe('contiguous and protocol-scoped stream segments', () => {
  it('closes Bedrock thinking on contentBlockStop and opens a new block for the next index', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { messageStart: { role: 'assistant' } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'one' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { contentBlockDelta: { contentBlockIndex: 1, delta: { reasoningContent: { text: 'two' } } } },
        { contentBlockStop: { contentBlockIndex: 1 } },
        { contentBlockDelta: { contentBlockIndex: 2, delta: { text: 'Hello' } } },
        { contentBlockStop: { contentBlockIndex: 2 } },
        { messageStop: { stopReason: 'end_turn' } },
      ),
    );

    const message = await new BedrockConverseProvider({
      baseUrl: 'https://bedrock.test',
      requestAuthorizer: async ({ headers }) => headers,
    })
      .stream(model('bedrock-converse-stream'), context, {
        requestPlan: plan('amazon-bedrock', 'bedrock-converse-stream', 'BedrockConverseStream', 'https://bedrock.test'),
      })
      .result();

    expect(thinkingBlocks(message).map((block) => block.providerOutputRef?.providerBlockKey)).toEqual([
      'output:thinking:0',
      'output:thinking:1',
    ]);
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'Hello' })]);
  });

  it('opens a new Chat Completions thinking segment after a text switch', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { choices: [{ index: 0, delta: { reasoning_content: 'one' } }] },
        { choices: [{ index: 0, delta: { content: 'hello' } }] },
        { choices: [{ index: 0, delta: { reasoning_content: 'two' } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ),
    );

    const message = await new OpenAICompatibleProvider({ apiKey: 'secret', baseUrl: 'https://example.test/v1' })
      .stream(model('openai-compatible'), context, {
        requestPlan: plan('openai', 'openai-compatible', 'OpenAICompatibleChatCompletions', 'https://example.test/v1'),
      })
      .result();
    const thinking = thinkingBlocks(message);
    expect(thinking).toHaveLength(2);
    expect(thinking[0]?.providerOutputRef?.providerBlockKey).not.toBe(thinking[1]?.providerOutputRef?.providerBlockKey);
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'hello' })]);
  });

  it('opens a new Mistral thinking segment after a text switch', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { choices: [{ delta: { reasoning_content: 'one' } }] },
        { choices: [{ delta: { content: 'hello' } }] },
        { choices: [{ delta: { reasoning_content: 'two' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ),
    );

    const message = await new MistralProvider({ apiKey: 'secret', baseUrl: 'https://mistral.test/v1' })
      .stream(model('mistral-conversations'), context, {
        requestPlan: plan('mistral', 'mistral-conversations', 'MistralConversations', 'https://mistral.test/v1'),
      })
      .result();
    expect(thinkingBlocks(message)).toHaveLength(2);
  });

  it('opens a new Gemini thinking segment after a text switch', async () => {
    vi.stubGlobal('fetch', async () =>
      sse(
        { candidates: [{ content: { parts: [{ text: 'one', thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: 'hello' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'two', thought: true }] }, finishReason: 'STOP' }] },
      ),
    );

    const message = await new GeminiProvider({ apiKey: 'secret', baseUrl: 'https://generativelanguage.googleapis.com' })
      .stream(model('google-gemini'), context, {
        requestPlan: plan(
          'google-ai-studio',
          'google-gemini',
          'GoogleGemini',
          'https://generativelanguage.googleapis.com',
        ),
      })
      .result();
    expect(thinkingBlocks(message)).toHaveLength(2);
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'hello' })]);
  });

  it('opens a new Ollama thinking segment after a text switch', async () => {
    vi.stubGlobal('fetch', async () =>
      jsonl(
        { message: { role: 'assistant', thinking: 'one' }, done: false },
        { message: { role: 'assistant', content: 'hello' }, done: false },
        { message: { role: 'assistant', thinking: 'two' }, done: true, done_reason: 'stop' },
      ),
    );

    const message = await new OllamaProvider({ baseUrl: 'http://localhost:11434' })
      .stream(model('ollama'), context, {
        requestPlan: plan(
          'ollama',
          'ollama-openai-compatible',
          'OllamaOpenAICompatibleChatCompletions',
          'http://localhost:11434',
        ),
      })
      .result();
    expect(thinkingBlocks(message)).toHaveLength(2);
    expect(textBlocks(message)).toEqual([expect.objectContaining({ text: 'hello' })]);
  });
});
