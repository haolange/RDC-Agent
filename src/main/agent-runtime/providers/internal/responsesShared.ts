import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { createContinuationArtifact } from '../../reasoning/ContinuationArtifacts';
import { decideContinuationReplay } from '../../reasoning/ContinuationReplayPolicy';
import { createProviderStateRef, findLatestProviderState } from '../../reasoning/ProviderStateRefs';
import { partitionSystemPrompt } from '../promptCacheWire';
import { buildOpenAiResponsesReasoning, reasoningVisibilityRequest } from '../reasoningWire';
import { reasoningProjectionSource } from '../reasoningProjection';
import { AssistantStreamBuilder, createProviderOutputRef, ProviderStreamProtocolError } from './AssistantStreamBuilder';
import { ResponsesItemChannels, type ResponsesItemIdentity } from './responsesItemChannels';
import { createProviderStreamFailure, ProviderWireFailureError } from './http';
import { readProviderFrames, type ProviderStreamRun } from './providerStreamDriver';
import { ToolCallAccumulator } from './toolCallAccumulator';
import { normalizeUsage, type UsageFieldMap } from './usageNormalizer';
import type { RequestPlan } from '@shared/types/providerCapability';
import type {
  Context,
  Message,
  Model,
  ProviderContinuationArtifact,
  StreamOptions,
  ToolDefinition,
} from '../../core/types';

export const RESPONSES_REASONING_INCLUDE = 'reasoning.encrypted_content';

interface ResponsesCompletedPayload {
  service_tier?: string;
  id?: string;
  model?: string;
  status?: string;
  output?: unknown[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
}

type InputMessageContent =
  | string
  | Array<{
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }>;

type ResponsesInputContentPart =
  | { type: 'input_text'; text: string; prompt_cache_breakpoint?: { mode: 'explicit' } }
  | { type: 'input_image'; image_url: string };

const RESPONSES_USAGE_FIELDS: UsageFieldMap<NonNullable<ResponsesCompletedPayload['usage']>> = {
  inputTokens: (usage) => usage.input_tokens,
  outputTokens: (usage) => usage.output_tokens,
  totalTokens: (usage) => usage.total_tokens,
  cacheReadTokens: (usage) => usage.input_tokens_details?.cached_tokens,
  cacheWriteTokens: (usage) => usage.input_tokens_details?.cache_write_tokens,
  reasoningTokens: (usage) => usage.output_tokens_details?.reasoning_tokens,
};

/** One Responses stream frame is a JSON object; its fields are read through the typed readers below. */
const ResponsesFrameSchema = z.record(z.string(), z.unknown());

/** The Responses surface a stream comes from: its protocol name and the messages its failures fall back to. */
export interface ResponsesStreamSurface {
  protocol: string;
  failureMessages: { failed: string; error: string };
}

interface ResponsesStream {
  items: ResponsesItemChannels;
  calls: ToolCallAccumulator<number>;
  plan: RequestPlan;
  terminalRef: ReturnType<typeof createProviderOutputRef>;
}

const rawItemDialect = {
  reasoning: 'raw',
  previousState: () => undefined,
  responseState: () => undefined,
  cache: () => undefined,
  fields: () => ({}),
} as const;

const encryptedItemDialect = {
  reasoning: 'opaque',
  previousState: findLatestProviderState,
  responseState: createProviderStateRef,
  cache: (options: StreamOptions) => options.promptCache,
  fields: (plan: RequestPlan, include?: readonly string[]) => ({
    store: plan.statePlan.store,
    parallel_tool_calls: true,
    ...(include?.includes(RESPONSES_REASONING_INCLUDE) ? { include: [RESPONSES_REASONING_INCLUDE] } : {}),
  }),
} as const;

function responsesDialect(plan: RequestPlan) {
  return plan.executionIdentity.protocolDialect === 'DeepSeekResponses' ? rawItemDialect : encryptedItemDialect;
}

function receiveItem(
  stream: ResponsesStream,
  item: Record<string, unknown>,
  index: number | undefined,
  complete: boolean,
): void {
  const { items, calls, plan, terminalRef } = stream;
  const id = items.identify(index, readString(item.id), readString(item.type), complete ? 'itemDone' : 'open');
  if (item.type === 'function_call') {
    const ref = items.toolRef(id);
    const callId = readString(item.call_id);
    const name = readString(item.name);
    if (item.arguments != null && typeof item.arguments !== 'string')
      throw new ProviderStreamProtocolError('PROVIDER_STREAM_MALFORMED_FRAME', ref, 'Invalid function arguments.');
    if (complete) calls.complete(id.outputIndex, ref, callId, name, item.arguments ?? undefined);
    else {
      calls.start(id.outputIndex, ref, callId, name);
      if (item.arguments) calls.appendArguments(id.outputIndex, ref, item.arguments);
    }
  } else if (item.type === 'message') {
    items.setPhase(id, item.phase, complete);
    if (complete && Array.isArray(item.content))
      item.content.forEach((entry, index) => {
        const part = readRecord(entry);
        if (part?.type === 'refusal')
          throw new ProviderWireFailureError(terminalRef.protocol, 'Model refused the request.', { kind: 'refusal' });
        if (part?.type === 'output_text' && typeof part.text === 'string') items.textPart(id, index, part.text, true);
      });
  } else if (item.type === 'reasoning') {
    const mode = responsesDialect(plan).reasoning;
    const artifact = createResponsesReasoningArtifact(plan, item);
    items.reasoningItem(id, mode, artifact);
    if (!complete) return;
    if (Array.isArray(item.summary))
      item.summary.forEach((entry, index) => {
        const text = readRecord(entry)?.text;
        if (typeof text === 'string') items.reasoningPart(id, 'summary', index, text, true);
      });
    if (mode === 'raw') {
      if (typeof item.content === 'string') items.reasoningPart(id, 'raw', 0, item.content, true);
      if (Array.isArray(item.content))
        item.content.forEach((entry, index) => {
          const part = readRecord(entry);
          const text = part?.text ?? part?.content;
          if (typeof text === 'string') items.reasoningPart(id, 'raw', index, text, true);
        });
    }
  }
}

function receivePart(
  items: ResponsesItemChannels,
  identify: (kind: string) => ResponsesItemIdentity,
  event: Record<string, unknown>,
  type: string,
  terminalRef: ResponsesStream['terminalRef'],
): void {
  const part = readRecord(event.part);
  const generic = type.startsWith('response.content_part.');
  if (part?.type === 'refusal')
    throw new ProviderWireFailureError(terminalRef.protocol, 'Model refused the request.', { kind: 'refusal' });
  if (generic && part?.type !== 'output_text' && part?.type !== 'reasoning_text')
    throw new ProviderStreamProtocolError(
      'PROVIDER_STREAM_MALFORMED_FRAME',
      terminalRef,
      'Unknown Responses content part type.',
    );
  const summary = type.startsWith('response.reasoning_summary');
  const raw = generic ? part?.type === 'reasoning_text' : type.startsWith('response.reasoning_text');
  const identity = identify(summary || raw ? 'reasoning' : 'message');
  if (type === 'response.content_part.added') return;
  const text = event.delta ?? event.text ?? event.reasoning_text ?? part?.text;
  const complete = type.endsWith('.done');
  if (text === undefined && complete) return;
  if (typeof text !== 'string')
    throw new ProviderStreamProtocolError(
      'PROVIDER_STREAM_MALFORMED_FRAME',
      terminalRef,
      'Missing Responses part text.',
    );
  const index = readNumber(event.content_index) ?? 0;
  if (summary) items.reasoningPart(identity, 'summary', readNumber(event.summary_index) ?? 0, text, complete);
  else if (raw) items.reasoningPart(identity, 'raw', index, text, complete);
  else items.textPart(identity, index, text, complete);
}

export async function consumeResponsesEventStream(
  response: Response,
  { builder, signal }: ProviderStreamRun,
  options: StreamOptions,
  surface: ResponsesStreamSurface,
): Promise<{ sawOutput: boolean }> {
  const { protocol } = surface;
  const plan = options.requestPlan;
  const items = new ResponsesItemChannels(protocol, builder, {
    summary: reasoningProjectionSource(plan, 'summary'),
    raw: reasoningProjectionSource(plan, 'raw'),
    opaque: reasoningProjectionSource(plan, 'opaque'),
  });
  const calls = new ToolCallAccumulator<number>(builder);
  const terminalRef = createProviderOutputRef({
    protocol,
    providerBlockKey: 'response:terminal',
    contentIndex: 1_000_000,
  });
  const reasoningEventCounts: Record<string, number> = {};
  let terminal = false;

  const stream = { items, calls, plan, terminalRef };

  function malformed(message: string) {
    return new ProviderStreamProtocolError('PROVIDER_STREAM_MALFORMED_FRAME', terminalRef, message);
  }

  function finish(payload: Record<string, unknown> | null, incomplete: boolean): void {
    if (!payload) throw malformed('Missing Responses completion payload.');
    if (payload.status === 'failed' || payload.error) {
      throw createProviderStreamFailure(protocol, {
        error: readRecord(payload.error),
        event: payload,
        fallbackMessage: surface.failureMessages.failed,
      });
    }
    if (payload.status != null && payload.status !== 'completed' && payload.status !== 'incomplete')
      throw malformed('Unexpected Responses completion status.');
    const reason = readRecord(payload.incomplete_details)?.reason;
    if (reason === 'content_filter')
      throw new ProviderWireFailureError(protocol, 'Provider filtered the output.', { kind: 'filtered', code: reason });
    const limited = incomplete || payload.status === 'incomplete';
    if (limited ? reason !== 'max_output_tokens' : reason != null)
      throw malformed('Missing or conflicting Responses incomplete reason.');
    if (payload.output != null && !Array.isArray(payload.output)) throw malformed('Invalid Responses output.');
    if (Array.isArray(payload.output))
      payload.output.forEach((entry, index) => {
        const item = readRecord(entry);
        if (!item) throw malformed('Invalid Responses output item.');
        receiveItem(stream, item, index, true);
      });
    applyCompletedUsage(builder, payload);
    if (!limited) {
      calls.assertClosed();
      const state = responsesDialect(plan).responseState(plan, readString(payload.id));
      if (state) builder.setProviderState(state);
    }
    items.closeRemaining();
    builder.markTerminal(limited ? 'length' : calls.count ? 'toolUse' : 'stop');
  }

  const frames = { providerApi: protocol, framing: 'sse', frameSchema: ResponsesFrameSchema } as const;
  for await (const event of readProviderFrames(response, signal, options, frames)) {
    const type = readString(event.type);
    if (terminal)
      throw new ProviderStreamProtocolError(
        'PROVIDER_STREAM_EVENT_AFTER_TERMINAL',
        terminalRef,
        'Event after Responses terminal.',
      );
    if (type.startsWith('response.reasoning')) reasoningEventCounts[type] = (reasoningEventCounts[type] ?? 0) + 1;
    const index = readNumber(event.output_index) ?? undefined;
    const identity = (kind: string) =>
      items.identify(index, readString(event.item_id), kind, type.endsWith('.done') ? 'partDone' : 'open');
    switch (type) {
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = readRecord(event.item);
        if (!item) throw malformed('Missing Responses output item.');
        receiveItem(stream, item, index, type === 'response.output_item.done');
        break;
      }
      case 'response.function_call_arguments.delta': {
        const id = identity('function_call');
        calls.appendArguments(id.outputIndex, items.toolRef(id), readString(event.delta));
        break;
      }
      case 'response.function_call_arguments.done':
        if (typeof event.arguments !== 'string') throw malformed('Missing completed function arguments.');
        builder.confirmToolCall(items.toolRef(identity('function_call')), event.arguments, '', readString(event.name));
        break;
      case 'response.refusal.delta':
      case 'response.refusal.done':
        throw new ProviderWireFailureError(protocol, 'Model refused the request.', { kind: 'refusal' });
      case 'response.output_text.delta':
      case 'response.output_text.done':
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_summary_part.done':
      case 'response.reasoning_text.delta':
      case 'response.reasoning_text.done': {
        receivePart(items, identity, event, type, terminalRef);
        break;
      }
      case 'response.completed':
      case 'response.incomplete':
        finish(readRecord(event.response), type === 'response.incomplete');
        terminal = true;
        break;
      case 'response.failed':
      case 'error':
        throw createProviderStreamFailure(protocol, {
          error: readRecord(readRecord(event.response)?.error) ?? readRecord(event.error),
          event,
          fallbackMessage: type === 'error' ? surface.failureMessages.error : surface.failureMessages.failed,
        });
    }
  }
  const summaryParts = items.summaryPartReports();
  if (Object.keys(reasoningEventCounts).length || summaryParts.length)
    builder.setExecution({ reasoningEvents: { events: reasoningEventCounts, summaryParts } });
  return { sawOutput: builder.hasOutput };
}

export function buildResponsesRequestBody(
  model: Model,
  context: Context,
  options: StreamOptions,
): Record<string, unknown> {
  const dialect = responsesDialect(options.requestPlan);
  const cache = dialect.cache(options);
  const providerState = dialect.previousState(context, options.requestPlan);
  const inputContext = providerState
    ? { ...context, messages: context.messages.slice(providerState.assistantMessageIndex + 1) }
    : context;
  const prompt = partitionSystemPrompt(context);
  const explicitBreakpoint =
    cache?.enabled === true &&
    cache.breakpointCarrier === 'openai-prompt-cache' &&
    (cache.breakpoint === 'explicit' || cache.breakpoint === 'automatic-and-explicit');
  const input = toResponsesInput(inputContext, options.requestPlan);
  if (explicitBreakpoint) {
    if (!prompt.stableText) {
      throw new AppError(
        'PROMPT_CACHE_STABLE_PREFIX_UNAVAILABLE',
        'explicit OpenAI cache mode requires PromptPlan-owned stable segments.',
      );
    }
    const content: ResponsesInputContentPart[] = [
      {
        type: 'input_text',
        text: prompt.stableText,
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ];
    if (prompt.volatileText) {
      content.push({ type: 'input_text', text: prompt.volatileText });
    }
    input.unshift({ type: 'message', role: 'developer', content });
  }
  const reasoningPayload = buildOpenAiResponsesReasoning(options.reasoning, reasoningVisibilityRequest(options));
  const body: Record<string, unknown> = {
    model: model.id,
    input,
    stream: true,
    ...dialect.fields(options.requestPlan, reasoningPayload.include),
  };
  if (
    cache?.enabled &&
    (cache.keyCarrier === 'prompt-cache-key' || cache.keyCarrier === 'session-id-and-prompt-cache-key') &&
    cache.requestKey
  ) {
    body.prompt_cache_key = cache.requestKey;
  }
  if (explicitBreakpoint) {
    body.prompt_cache_options = {
      mode: cache.breakpoint === 'explicit' ? 'explicit' : 'implicit',
      ...(cache.ttl === 'thirty-minutes' ? { ttl: '30m' } : {}),
    };
  }
  if (providerState) body.previous_response_id = providerState.state.value;
  if (!explicitBreakpoint && prompt.combinedText) {
    body.instructions = prompt.combinedText;
  }
  if (typeof options.temperature === 'number') body.temperature = options.temperature;
  if (reasoningPayload.reasoning) {
    body.reasoning = reasoningPayload.reasoning;
  }
  const maxTokens = options.maxTokens ?? model.maxTokens;
  if (typeof maxTokens === 'number' && maxTokens > 0) {
    body.max_output_tokens = maxTokens;
  }
  if (context.tools && context.tools.length > 0) {
    body.tools = context.tools.map(toResponsesTool);
    body.tool_choice = 'auto';
  }
  return body;
}

export function toResponsesInput(context: Context, requestPlan: RequestPlan): unknown[] {
  const items: unknown[] = [];
  for (const message of context.messages) {
    items.push(...convertMessage(message, requestPlan));
  }
  return items;
}

function convertMessage(message: Message, requestPlan: RequestPlan): unknown[] {
  if (message.role === 'user') {
    return [toInputMessage('user', message.content)];
  }

  if (message.role === 'assistant') {
    const items: unknown[] = [];
    for (const block of message.content) {
      if (block.type === 'thinking') {
        const replayItem = toResponsesReasoningReplayItem(
          block.continuation,
          requestPlan,
          message.content.some((candidate) => candidate.type === 'toolCall'),
        );
        if (replayItem) items.push(replayItem);
      } else if (block.type === 'text' && block.text) {
        items.push({
          role: 'assistant',
          content: block.text,
          type: 'message',
          ...(block.phase ? { phase: block.phase } : {}),
        });
      } else if (block.type === 'toolCall') {
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.arguments),
          status: 'completed',
        });
      }
    }
    return items;
  }

  const output = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  return [
    {
      type: 'function_call_output',
      call_id: message.toolCallId,
      output,
    },
  ];
}

function toInputMessage(role: 'user' | 'assistant', content: InputMessageContent): unknown {
  if (typeof content === 'string') {
    return { role, content, type: 'message' };
  }
  const parts: ResponsesInputContentPart[] = content.flatMap((block): ResponsesInputContentPart[] => {
    if (block.type === 'text') {
      return [{ type: 'input_text', text: block.text ?? '' }];
    }
    if (block.type === 'image' && block.data && block.mimeType) {
      return [{ type: 'input_image', image_url: `data:${block.mimeType};base64,${block.data}` }];
    }
    return [];
  });
  return { role, content: parts.length > 0 ? parts : [{ type: 'input_text', text: '' }], type: 'message' };
}

function toResponsesReasoningReplayItem(
  artifact: ProviderContinuationArtifact | undefined,
  requestPlan: RequestPlan,
  sameToolLoop: boolean,
): Record<string, unknown> | null {
  const decision = decideContinuationReplay(artifact, requestPlan, { sameToolLoop });
  if (decision.action !== 'replay' || !artifact || artifact.carrier !== 'reasoning-item') return null;
  if (artifact.raw) return artifact.raw;
  const item: Record<string, unknown> = { type: artifact.type || 'reasoning' };
  if (artifact.id) item.id = artifact.id;
  if (artifact.encryptedContent) item.encrypted_content = artifact.encryptedContent;
  return item.id || item.encrypted_content ? item : null;
}

function toResponsesTool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  };
}

function applyCompletedUsage(builder: AssistantStreamBuilder, payload: ResponsesCompletedPayload): void {
  builder.setExecution({
    ...(typeof payload.model === 'string' ? { modelId: payload.model } : {}),
    ...(typeof payload.service_tier === 'string' ? { serviceTier: payload.service_tier } : {}),
  });
  if (payload.usage) builder.setUsage(normalizeUsage(payload.usage, RESPONSES_USAGE_FIELDS));
}

function createResponsesReasoningArtifact(
  requestPlan: RequestPlan,
  item: Record<string, unknown> | null | undefined,
): ProviderContinuationArtifact | undefined {
  if (readString(item?.type) !== 'reasoning') return undefined;
  const encryptedContent = readString(item?.encrypted_content) || readString(item?.encryptedContent);
  return createContinuationArtifact(requestPlan, {
    type: 'reasoning',
    id: readString(item?.id) || undefined,
    encryptedContent: encryptedContent || undefined,
    raw: item ?? undefined,
  });
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
