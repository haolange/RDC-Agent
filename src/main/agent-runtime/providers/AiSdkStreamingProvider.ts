import {
  jsonSchema,
  streamText,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from 'ai';
import { StreamChannelRefs } from './internal/streamChannelRefs';
import { normalizeError, ProviderTimeoutError, ProviderWireFailureError } from './internal/http';
import { startProviderStream, type ProviderStreamFailure } from './internal/providerStreamDriver';
import { ToolCallAccumulator } from './internal/toolCallAccumulator';
import { normalizeUsage, type UsageFieldMap } from './internal/usageNormalizer';
import { type AssistantStreamBuilder, ProviderStreamProtocolError } from './internal/AssistantStreamBuilder';
import type { EventStream } from '../core/EventStream';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  StopReason,
  StreamOptions,
} from '../core/types';
import type { ProviderStrategy } from '../core/ProviderRegistry';
import type { SharedV3ProviderOptions } from '@ai-sdk/provider';

type RuntimeLanguageModel = Exclude<LanguageModel, string>;

const AI_SDK_USAGE_FIELDS: UsageFieldMap<LanguageModelUsage> = {
  inputTokens: (usage) => usage.inputTokens,
  outputTokens: (usage) => usage.outputTokens,
  totalTokens: (usage) => usage.totalTokens,
  cacheReadTokens: (usage) => usage.inputTokenDetails.cacheReadTokens,
  cacheWriteTokens: (usage) => usage.inputTokenDetails.cacheWriteTokens,
  reasoningTokens: (usage) => usage.outputTokenDetails.reasoningTokens,
};

/**
 * The SDK owns the transport and reports an aborted request its own way, so any failure after the signal fired is an
 * abort, reported with the error the SDK threw. A signal the stream watchdog fired is not an abort but a timeout, and
 * is reported as the timeout error it carries.
 */
function sdkStreamFailure(thrown: unknown, signal: AbortSignal): ProviderStreamFailure {
  if (signal.reason instanceof ProviderTimeoutError) return { error: signal.reason, reason: 'error' };
  const error = normalizeError(thrown);
  return { error, reason: signal.aborted || error.name === 'AbortError' ? 'aborted' : 'error' };
}

export interface AiSdkStreamingProviderOptions {
  api: string;
  createModel: (model: Model, context: Context, options: StreamOptions) => Promise<RuntimeLanguageModel>;
  providerOptions?: (options: StreamOptions) => SharedV3ProviderOptions | undefined;
}
export class AiSdkStreamingProvider implements ProviderStrategy {
  readonly api: string;
  private readonly createModel: AiSdkStreamingProviderOptions['createModel'];
  private readonly resolveProviderOptions: AiSdkStreamingProviderOptions['providerOptions'];
  constructor(options: AiSdkStreamingProviderOptions) {
    this.api = options.api;
    this.createModel = options.createModel;
    this.resolveProviderOptions = options.providerOptions;
  }
  stream(model: Model, context: Context, options: StreamOptions): EventStream<AssistantMessageEvent, AssistantMessage> {
    const request = { providerApi: this.api, model, options, failure: sdkStreamFailure };
    return startProviderStream(request, async ({ builder, signal, touch }) => {
      if (options.requestPlan.effectiveModelId !== model.id)
        throw new Error(`RequestPlan model ${options.requestPlan.effectiveModelId} does not match ${model.id}.`);
      const languageModel = await this.createModel(model, context, options);
      const result = streamText({
        model: languageModel,
        system: context.systemPrompt,
        messages: toModelMessages(context.messages),
        tools: toAiSdkTools(context),
        maxOutputTokens: options.maxTokens ?? model.maxTokens,
        temperature: options.temperature,
        providerOptions: this.resolveProviderOptions?.(options),
        abortSignal: signal,
        maxRetries: 0,
      });
      return { sawOutput: await consumeFullStream(result.fullStream, builder, model, touch) };
    });
  }
}

function toAiSdkTools(context: Context): ToolSet | undefined {
  if (!context.tools?.length) return undefined;
  return Object.fromEntries(
    context.tools.map((entry) => [
      entry.name,
      tool({
        description: entry.description,
        inputSchema: jsonSchema(entry.parameters as Parameters<typeof jsonSchema>[0]),
      }),
    ]),
  );
}

function toModelMessages(messages: Message[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.role === 'user') {
      return {
        role: 'user',
        content:
          typeof message.content === 'string'
            ? message.content
            : message.content.map((block) =>
                block.type === 'text'
                  ? { type: 'text' as const, text: block.text }
                  : { type: 'image' as const, image: block.data, mediaType: block.mimeType },
              ),
      };
    }
    if (message.role === 'assistant') {
      const content: Array<
        { type: 'text'; text: string } | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
      > = [];
      for (const block of message.content) {
        if (block.type === 'text') content.push({ type: 'text', text: block.text });
        else if (block.type === 'toolCall') {
          content.push({
            type: 'tool-call',
            toolCallId: block.id,
            toolName: block.name,
            input: block.arguments,
          });
        }
      }
      return { role: 'assistant', content };
    }
    const content = message.content.map((block) =>
      block.type === 'text'
        ? { type: 'text' as const, text: block.text }
        : { type: 'image-data' as const, data: block.data, mediaType: block.mimeType },
    );
    return {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          output: message.isError
            ? {
                type: 'error-text',
                value: content
                  .filter((part) => part.type === 'text')
                  .map((part) => part.text)
                  .join('\n'),
              }
            : { type: 'content', value: content },
        },
      ],
    };
  });
}

async function consumeFullStream(
  parts: AsyncIterable<TextStreamPart<ToolSet>>,
  builder: AssistantStreamBuilder,
  model: Model,
  touch: () => void,
): Promise<boolean> {
  const channels = new StreamChannelRefs(model.api);
  const toolCalls = new ToolCallAccumulator<string>(builder);
  let sawTextOrThinking = false;
  const refFor = (id: string) =>
    channels.ref({
      providerBlockKey: `part:${id}`,
      itemId: id,
    });
  const thinkingInput = {
    kind: 'unknown' as const,
    source: 'unknown' as const,
    visibility: 'raw-collapsed' as const,
  };

  for await (const part of parts) {
    // The SDK emits `start` before any request is sent, so it is not evidence that the provider answered.
    if (part.type !== 'start') touch();
    const partWithId = part as TextStreamPart<ToolSet> & { id?: string };
    if (part.type === 'text-start') {
      builder.startText(refFor(part.id));
      sawTextOrThinking = true;
    } else if (part.type === 'text-delta') {
      builder.appendText(refFor(part.id), part.text);
    } else if (part.type === 'text-end') {
      builder.endText(refFor(part.id));
    } else if (part.type === 'reasoning-start') {
      builder.startThinking(refFor(part.id), thinkingInput);
      sawTextOrThinking = true;
    } else if (part.type === 'reasoning-delta') {
      builder.appendThinking(refFor(part.id), part.text, thinkingInput);
    } else if (part.type === 'reasoning-end') {
      builder.endThinking(refFor(part.id));
    } else if (part.type === 'tool-input-start') {
      toolCalls.start(part.id, refFor(part.id), part.id, part.toolName);
    } else if (part.type === 'tool-input-delta') {
      toolCalls.appendArguments(part.id, refFor(part.id), part.delta);
    } else if (part.type === 'tool-call') {
      const ref = refFor(part.toolCallId);
      toolCalls.complete(part.toolCallId, ref, part.toolCallId, part.toolName, JSON.stringify(part.input ?? {}));
    } else if (part.type === 'finish') {
      builder.setUsage(normalizeUsage(part.totalUsage, AI_SDK_USAGE_FIELDS));
      const reason = mapFinishReason(part.finishReason, model.api);
      if (reason !== 'length') toolCalls.assertClosed();
      builder.markTerminal(reason);
    } else if (part.type === 'abort') {
      throw new DOMException('The provider stream was aborted.', 'AbortError');
    } else if (part.type === 'error') {
      throw normalizeError(part.error);
    } else if (partWithId.id) {
      refFor(partWithId.id);
    }
  }
  return sawTextOrThinking || toolCalls.count > 0;
}

function mapFinishReason(reason: string, api: string): StopReason {
  if (reason === 'length') return 'length';
  if (reason === 'tool-calls') return 'toolUse';
  if (reason === 'stop') return 'stop';
  if (reason === 'content-filter')
    throw new ProviderWireFailureError(api, 'Provider filtered the output.', { kind: 'filtered', code: reason });
  if (reason === 'error') throw new ProviderWireFailureError(api, 'SDK reported a failed request.', { code: reason });
  throw new ProviderStreamProtocolError(
    'PROVIDER_STREAM_TRUNCATED',
    { protocol: api, providerBlockKey: 'finish', contentIndex: 0 },
    'SDK stream ended without a recognized finish reason.',
  );
}
