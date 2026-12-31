import { AppError } from '@shared/errors/appError';
/** Request budgeting and model-window conversion; canonical history is never truncated. */
import { tokenizerService } from '../core/TokenizerService';
import { withoutNestedExchanges } from '../../runtime/nestedToolExchanges';
import type { AgentMessage, ImageContent, Message, TextContent, UserMessage } from '../core/types';

export interface ContextManagerConfig {
  contextTokenLimit: number;
  measureOccupancy?: (messages: AgentMessage[]) => number;
  triggerLimit?: number;
  compact?: (
    messages: AgentMessage[],
    signal?: AbortSignal,
    onProgress?: (progress: import('@shared/types/agentRuntime').AgentContextCompactedPayload) => void,
  ) => Promise<CompressResult>;
}
export interface CompressResult {
  messages: AgentMessage[];
  summary?: string;
}
export class ContextManager {
  constructor(private config: ContextManagerConfig) {
    if (!Number.isFinite(config.contextTokenLimit) || config.contextTokenLimit <= 0) {
      throw new Error('ContextManager requires a positive RequestPlan context budget.');
    }
  }
  get tokenLimit(): number {
    return this.config.contextTokenLimit;
  }
  setRequestTokenLimit(limit: number): void {
    if (!Number.isFinite(limit) || limit <= 0)
      throw new AppError('PROMPT_OVERHEAD_EXCEEDS_BUDGET', 'no conversation budget remains.');
    this.config.contextTokenLimit = limit;
  }
  convertToLlm(messages: AgentMessage[]): Message[] {
    return convertAgentMessagesToLlm(messages);
  }
  private exceedsBudget(messages: AgentMessage[]): boolean {
    const occupancy = this.config.measureOccupancy?.(messages) ?? this.estimateTokens(messages);
    const limit =
      this.config.measureOccupancy && this.config.triggerLimit !== undefined
        ? this.config.triggerLimit
        : this.config.contextTokenLimit;
    return occupancy > limit;
  }

  async compress(
    messages: AgentMessage[],
    signal?: AbortSignal,
    onProgress?: (progress: import('@shared/types/agentRuntime').AgentContextCompactedPayload) => void,
  ): Promise<CompressResult> {
    signal?.throwIfAborted();
    // The coordinator can reuse a verified window even when canonical history is large.
    if (this.config.compact) {
      const result = await this.config.compact([...messages], signal, onProgress);
      signal?.throwIfAborted();
      if (this.exceedsBudget(result.messages)) {
        throw new AppError(
          'CONTEXT_CANNOT_FIT',
          'recoverable context exceeds request budget; original history retained.',
        );
      }
      return result;
    }
    if (this.exceedsBudget(messages)) {
      throw new AppError(
        'CONTEXT_CANNOT_FIT',
        'a recoverable compaction service is required; original history retained.',
      );
    }
    return { messages: [...messages] };
  }
  /** Split typed derived context from ordinary conversation without content guessing. */
  classifyMessages(messages: AgentMessage[]): {
    summaryTokens: number;
    conversationTokens: number;
    conversationCount: number;
  } {
    const summaryMessages = messages.filter(
      (message): message is UserMessage => message.role === 'user' && Boolean(message.derivedContext),
    );
    const conversationMessages = messages.filter((message) => !(message.role === 'user' && message.derivedContext));
    return {
      summaryTokens: this.estimateTokens(summaryMessages),
      conversationTokens: this.estimateTokens(conversationMessages),
      conversationCount: conversationMessages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
    };
  }

  /** The tokens the conversation messages take in the next request; host-only messages are never sent. */
  estimateTokens(messages: AgentMessage[]): number {
    return tokenizerService.countMessagesTokens(messages.filter(isConversationMessage));
  }
}

const isConversationMessage = (message: AgentMessage): message is Message =>
  message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult';

/** The line that tells the model a durable user-role message was written by the host, not typed by the person. */
const HOST_AUTHORED_LABEL: Partial<Record<NonNullable<UserMessage['hostOrigin']>, string>> = {
  'host-prompt':
    "[Host prompt: the app sent this for a control the person used (such as the plan's Execute button). It is not the person's own words; their constraints are in their own messages.]",
  recovery: "[Host recovery prompt: the app sent this after a truncated response. It is not the person's own words.]",
};

function labelHostAuthored(message: UserMessage): UserMessage {
  const label = message.hostOrigin ? HOST_AUTHORED_LABEL[message.hostOrigin] : undefined;
  if (!label) return message;
  const content =
    typeof message.content === 'string'
      ? `${label}\n${message.content}`
      : [{ type: 'text' as const, text: label }, ...message.content];
  return { ...message, content };
}

export function convertAgentMessagesToLlm(messages: AgentMessage[]): Message[] {
  const next: Message[] = [];
  for (const message of messages.filter(isConversationMessage)) {
    if (message.role === 'user') {
      next.push(labelHostAuthored(message));
      continue;
    }
    if (message.role !== 'toolResult') {
      next.push(message);
      continue;
    }
    const result = withoutNestedExchanges(message);
    const images = result.content.filter(
      (block): block is ImageContent => block.type === 'image' && Boolean(block.data),
    );
    if (images.length === 0) {
      next.push(result);
      continue;
    }
    const textBlocks = result.content.filter((block): block is TextContent => block.type === 'text');
    next.push({
      ...result,
      content: [
        ...textBlocks,
        { type: 'text', text: `[${images.length} image(s) delivered as following user content]` },
      ],
    });
    next.push({
      role: 'user',
      content: [{ type: 'text', text: `Images from tool ${message.toolName}:` }, ...images],
      hostOrigin: 'tool-images',
      timestamp: message.timestamp,
    });
  }
  return next;
}
