import { describe, expect, it, vi } from 'vitest';
import { EventStream } from '../core/EventStream';
import { ProviderEmptyStreamError, ProviderHttpError, ProviderTimeoutError } from '../providers/internal/http';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { RecoverableContextWindow } from '../context/RecoverableContextWindow';
import { agentLoop, type AgentContext } from './AgentLoop';
import { AgentRecoveryAbortError, ErrorRecovery } from './ErrorRecovery';
import type { ProviderStrategy } from '../core/ProviderRegistry';
import type {
  AgentLoopEvent,
  AgentMessage,
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Model,
  StreamOptions,
} from '../core/types';

const TEST_MODEL: Model = {
  id: 'test-model',
  name: 'Test',
  provider: 'test',
  api: 'openai-completions',
  contextWindow: 128000,
  maxTokens: 4096,
  reasoning: false,
  vision: false,
};

const TEST_REQUEST_PLAN = createTestRequestPlan({
  providerId: 'test',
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

function makeAssistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: TEST_MODEL.id,
    provider: TEST_MODEL.provider,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    timestamp: Date.now(),
    stopReason: 'stop',
  };
}

function makeProviderStream(
  factory: () => Promise<AssistantMessage>,
): EventStream<AssistantMessageEvent, AssistantMessage> {
  const stream = new EventStream<AssistantMessageEvent, AssistantMessage>(
    (event) => event.type === 'done' || event.type === 'error',
    (event) => (event.type === 'done' || event.type === 'error' ? event.message : makeAssistantMessage('')),
  );
  void factory()
    .then((message) => {
      stream.push({ type: 'start', partial: makeAssistantMessage('') });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.complete(message);
    })
    .catch((error: Error) => {
      stream.error(error);
    });
  return stream;
}

describe('AgentLoop recovery diagnostics', () => {
  it('discards an unexecuted streamed tool call before retrying a failed provider response', async () => {
    const observedCallIds: string[][] = [];
    let attempts = 0;
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: (_model, requestContext) => {
        observedCallIds.push(
          requestContext.messages.flatMap((message) =>
            message.role === 'assistant'
              ? message.content.filter((block) => block.type === 'toolCall').map((block) => block.id)
              : [],
          ),
        );
        attempts += 1;
        if (attempts !== 1) return makeProviderStream(async () => makeAssistantMessage('recovered'));

        const response = new EventStream<AssistantMessageEvent, AssistantMessage>();
        const partial: AssistantMessage = {
          ...makeAssistantMessage(''),
          content: [{ type: 'toolCall', id: 'call_without_output', name: 'lookup', arguments: {} }],
          stopReason: 'error',
        };
        void Promise.resolve().then(() => {
          response.push({ type: 'start', partial });
          response.error(new ProviderHttpError('openai-responses', 500, 'stream interrupted'));
        });
        return response;
      },
    };
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 1 });
    vi.spyOn(recovery, 'getRetryDelay').mockReturnValue(0);
    const context: AgentContext = { messages: [] };
    const { stream, producerCompletion } = agentLoop(
      [
        {
          role: 'user',
          content: 'look up the value',
          timestamp: Date.now(),
        },
      ],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: recovery,
        maxTurns: 1,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      provider,
    );

    for await (const _event of stream) {
      // Drain the same UI stream that saw the failed partial response.
    }
    await producerCompletion;
    expect(attempts).toBe(2);
    expect(observedCallIds).toEqual([[], []]);
    // The final-request budget note was sent once, before the failed attempt, and the retry kept it in place.
    expect(context.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant']);
    expect(context.messages[1]).toMatchObject({ hostOrigin: 'request-tail' });
    expect(context.messages[2]).toMatchObject({ content: [{ type: 'text', text: 'recovered' }] });
  });

  it('compacts again in the same turn after a passing provider failure during compaction', async () => {
    const estimate = (messages: AgentMessage[]) => messages.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    const generate = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }))
      .mockResolvedValue({
        role: 'user',
        content: 'handoff',
        timestamp: 0,
        derivedContext: { viewId: 'view', handoffId: 'handoff', sourceHash: 'hash' },
      });
    const window = new RecoverableContextWindow({
      tokenLimit: 1500,
      estimate,
      save: async () => ({ uri: 'session://tool-outputs/source.json', hash: 'hash', context: '{}' }),
      generate,
      verify: async () => {},
    });
    const history: Message[] = [
      { role: 'user', content: 'x'.repeat(4000), timestamp: 0 },
      makeAssistantMessage('read'),
      { role: 'user', content: 'continue', timestamp: 0 },
    ];
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 1 });
    vi.spyOn(recovery, 'getRetryDelay').mockReturnValue(0);
    const context: AgentContext = { messages: history };
    const requests: Message[][] = [];
    const { stream, producerCompletion } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        transformContext: (messages, signal, onProgress) => window.prepare(messages, signal, onProgress),
        errorRecovery: recovery,
        maxTurns: 20,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      {
        api: 'openai-completions',
        stream: (_model, requestContext) => {
          requests.push(requestContext.messages);
          return makeProviderStream(async () => makeAssistantMessage('answered'));
        },
      },
    );
    for await (const _event of stream) {
      // Drain the turn.
    }
    await producerCompletion;
    expect(generate).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0])).toContain('handoff');
    expect(context.messages.at(-1)).toMatchObject({ content: [{ type: 'text', text: 'answered' }] });
  });

  it('emits started and completed diagnostics when retry succeeds', async () => {
    let attempts = 0;
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: () => {
        attempts += 1;
        if (attempts === 1) {
          const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
          void Promise.resolve().then(() => {
            stream.error(new Error('429 rate limit exceeded'));
          });
          return stream;
        }
        return makeProviderStream(async () => makeAssistantMessage('ok'));
      },
    };

    const events: AgentLoopEvent[] = [];
    const context: AgentContext = {
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          timestamp: Date.now(),
        },
      ],
    };
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 3 });

    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: recovery,
        maxTurns: 1,
        streamOptions: { maxTokens: 256, requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
      },
      provider,
    );

    for await (const event of stream) {
      events.push(event);
    }

    const diagnostics = events.filter((event) => event.type === 'diagnostic');
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      type: 'diagnostic',
      code: 'error_recovery_retry',
      phase: 'started',
      message: 'provider 错误，正在重试（第 1 次）',
    });
    expect(diagnostics[1]).toMatchObject({
      type: 'diagnostic',
      code: 'error_recovery_retry',
      phase: 'completed',
      message: '错误恢复成功，继续生成回复',
    });
  });

  it('does not emit recovery diagnostics when the first provider call succeeds', async () => {
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: () => makeProviderStream(async () => makeAssistantMessage('ok')),
    };

    const events: AgentLoopEvent[] = [];
    const context: AgentContext = {
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          timestamp: Date.now(),
        },
      ],
    };

    const { stream } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: new ErrorRecovery({ primaryModel: TEST_MODEL }),
        maxTurns: 1,
        streamOptions: { requestPlan: TEST_REQUEST_PLAN },
      },
      provider,
    );

    for await (const event of stream) {
      events.push(event);
    }

    expect(events.some((event) => event.type === 'diagnostic')).toBe(false);
  });

  it('aborts recovery sleep when stream is aborted', async () => {
    let attempts = 0;
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: () => {
        attempts += 1;
        const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
        void Promise.resolve().then(() => {
          stream.error(new Error('429 rate limit exceeded'));
        });
        return stream;
      },
    };
    const context: AgentContext = {
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          timestamp: Date.now(),
        },
      ],
    };
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 5 });
    const { stream, producerCompletion } = agentLoop(
      [],
      context,
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: recovery,
        maxTurns: 1,
        streamOptions: { maxTokens: 256, requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
      },
      provider,
    );

    // Abort during the long retry backoff.
    setTimeout(() => stream.abort(), 5);
    await expect(
      (async () => {
        for await (const _event of stream) {
          // drain
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await producerCompletion;
    expect(attempts).toBeGreaterThanOrEqual(1);
  });

  it('retains the original ProviderHttpError as cause when server_error retries abort', async () => {
    const original = new ProviderHttpError('openai-responses', 500, 'upstream exploded', '{"error":"boom"}');
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 3 });
    vi.spyOn(recovery, 'getRetryDelay').mockReturnValue(0);
    let attempts = 0;
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: () => {
        attempts += 1;
        const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
        void Promise.resolve().then(() => {
          stream.error(original);
        });
        return stream;
      },
    };
    const { stream, producerCompletion } = agentLoop(
      [],
      {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hello' }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: recovery,
        maxTurns: 1,
        streamOptions: { maxTokens: 256, requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
      },
      provider,
    );

    const rejected = await (async () => {
      try {
        for await (const _event of stream) {
          // drain
        }
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    await producerCompletion;

    expect(attempts).toBe(4);
    expect(rejected).toBeInstanceOf(AgentRecoveryAbortError);
    expect(rejected).toMatchObject({
      recoveryCategory: 'server_error',
      lastStatus: 500,
      attempts: 4,
      maxAttempts: 4,
    });
    expect((rejected as AgentRecoveryAbortError).cause).toBe(original);
  });

  it('retries empty_stream once then aborts with the original cause', async () => {
    const original = new ProviderEmptyStreamError('openai-responses');
    const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 3 });
    vi.spyOn(recovery, 'getRetryDelay').mockReturnValue(0);
    let attempts = 0;
    const provider: ProviderStrategy = {
      api: 'openai-completions',
      stream: () => {
        attempts += 1;
        const stream = new EventStream<AssistantMessageEvent, AssistantMessage>();
        void Promise.resolve().then(() => {
          stream.error(original);
        });
        return stream;
      },
    };
    const { stream, producerCompletion } = agentLoop(
      [],
      {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'hello' }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        model: TEST_MODEL,
        convertToLlm: (messages) => messages as Message[],
        errorRecovery: recovery,
        maxTurns: 1,
        streamOptions: { maxTokens: 256, requestPlan: TEST_REQUEST_PLAN } satisfies StreamOptions,
      },
      provider,
    );

    const rejected = await (async () => {
      try {
        for await (const _event of stream) {
          // drain
        }
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    await producerCompletion;

    expect(attempts).toBe(2);
    expect(rejected).toBeInstanceOf(AgentRecoveryAbortError);
    expect(rejected).toMatchObject({
      recoveryCategory: 'empty_stream',
      attempts: 2,
      maxAttempts: 2,
    });
    expect((rejected as AgentRecoveryAbortError).cause).toBe(original);
    expect(rejected).not.toMatchObject({ lastStatus: 502 });
  });

  describe('provider timeout recovery', () => {
    function timeoutProvider(timeout: ProviderTimeoutError, partialText: string) {
      let attempts = 0;
      const provider: ProviderStrategy = {
        api: 'openai-completions',
        stream: () => {
          attempts += 1;
          if (attempts > 1) return makeProviderStream(async () => makeAssistantMessage('recovered'));
          const response = new EventStream<AssistantMessageEvent, AssistantMessage>();
          void Promise.resolve().then(() => {
            if (partialText) {
              const partial: AssistantMessage = { ...makeAssistantMessage(partialText), stopReason: 'error' };
              response.push({ type: 'start', partial });
              response.push({ type: 'error', error: timeout, message: partial });
            }
            response.error(timeout);
          });
          return response;
        },
      };
      return { provider, attempts: () => attempts };
    }

    async function run(provider: ProviderStrategy) {
      const recovery = new ErrorRecovery({ primaryModel: TEST_MODEL, maxRetries: 3 });
      vi.spyOn(recovery, 'getRetryDelay').mockReturnValue(0);
      const events: AgentLoopEvent[] = [];
      const { stream, producerCompletion } = agentLoop(
        [{ role: 'user', content: 'go', timestamp: Date.now() }],
        { messages: [] },
        {
          model: TEST_MODEL,
          convertToLlm: (messages) => messages as Message[],
          errorRecovery: recovery,
          maxTurns: 1,
          streamOptions: { requestPlan: TEST_REQUEST_PLAN },
        },
        provider,
      );
      let failure: unknown;
      try {
        for await (const event of stream) events.push(event);
      } catch (error) {
        failure = error;
      }
      await producerCompletion.catch(() => undefined);
      return { events, failure };
    }

    it('retries a timeout that fired before any output', async () => {
      const { provider, attempts } = timeoutProvider(
        new ProviderTimeoutError('openai', 'first-byte', 20_000, false),
        '',
      );
      const { failure } = await run(provider);

      expect(failure).toBeUndefined();
      expect(attempts()).toBe(2);
    });

    it('surfaces a timeout after output without re-requesting, keeping the partial output visible', async () => {
      const { provider, attempts } = timeoutProvider(
        new ProviderTimeoutError('openai', 'idle', 60_000, true),
        'half an ans',
      );
      const { events, failure } = await run(provider);

      expect(attempts()).toBe(1);
      expect(failure).toBeInstanceOf(AgentRecoveryAbortError);
      expect(failure).toMatchObject({
        recoveryCategory: 'network_error',
        cause: { name: 'ProviderTimeoutError', afterContent: true },
        maxAttempts: 1,
      });
      const shown = events.filter((event) => event.type === 'message_start' || event.type === 'message_update');
      expect(JSON.stringify(shown)).toContain('half an ans');
    });
  });
});
