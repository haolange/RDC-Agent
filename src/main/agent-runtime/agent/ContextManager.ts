import { AppError } from '@shared/errors/appError';
/** Request budgeting and model-window conversion; canonical history is never truncated. */
import { charsToTokens } from '@shared/utils/tokens';
import { estimateBase64ImageTokens } from '../../runtime/imageTokens';
import { TokenizerService } from '../core/TokenizerService';
import type {
  AgentMessage,
  AssistantMessage,
  ImageContent,
  Message,
  ProviderContinuationArtifact,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from '../core/types';

export interface ContextManagerConfig {
  contextTokenLimit: number;
  tokenizer?: TokenizerService;
  modelId?: string;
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

  /** 估算消息 token 数（优先使用真实 tokenizer）。 */
  estimateTokens(messages: AgentMessage[]): number {
    const tokenizer = this.config.tokenizer;
    const modelId = this.config.modelId;

    if (tokenizer) {
      // 转换为 LLM Message 格式后使用真实 tokenizer 计数
      const llmMessages = messages
        .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult')
        .map((m) => ({
          role: m.role,
          content: 'content' in m ? (m as { content: unknown }).content : undefined,
        }));
      return tokenizer.countMessagesTokens(llmMessages, modelId);
    }

    // 回退：字符估算
    let chars = 0;
    for (const msg of messages) {
      chars += this.estimateMessageChars(msg);
    }
    return charsToTokens(chars);
  }

  private estimateMessageChars(msg: AgentMessage): number {
    if (msg.role === 'user') {
      return this.userContentChars((msg as UserMessage).content);
    }
    if (msg.role === 'assistant') {
      return this.assistantContentChars(msg as AssistantMessage);
    }
    if (msg.role === 'toolResult') {
      return this.toolResultSize(msg as ToolResultMessage);
    }
    // CustomAgentMessage
    try {
      return JSON.stringify(msg).length;
    } catch {
      return 0;
    }
  }

  private userContentChars(content: string | (TextContent | ImageContent)[]): number {
    if (typeof content === 'string') {
      return content.length;
    }
    let total = 0;
    for (const block of content) {
      if (block.type === 'text') {
        total += block.text.length;
      } else {
        total += estimateBase64ImageTokens(block.mimeType, block.data) * 4;
      }
    }
    return total;
  }

  private assistantContentChars(msg: AssistantMessage): number {
    let total = 0;
    for (const block of msg.content) {
      if (block.type === 'text') {
        total += block.text.length;
      } else if (block.type === 'thinking') {
        if (block.continuation) total += this.providerArtifactChars(block.continuation);
        else if (block.text) total += block.text.length;
      } else {
        total += JSON.stringify(block.arguments).length + block.name.length;
      }
    }
    return total;
  }

  private providerArtifactChars(artifact: ProviderContinuationArtifact): number {
    return JSON.stringify(artifact).length;
  }

  private toolResultSize(msg: ToolResultMessage): number {
    let total = 0;
    for (const block of msg.content) {
      if (block.type === 'text') {
        total += block.text.length;
      } else {
        total += estimateBase64ImageTokens(block.mimeType, block.data) * 4;
      }
    }
    return total;
  }
}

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
  for (const message of messages.filter(
    (value): value is Message => value.role === 'user' || value.role === 'assistant' || value.role === 'toolResult',
  )) {
    if (message.role === 'user') {
      next.push(labelHostAuthored(message));
      continue;
    }
    if (message.role !== 'toolResult') {
      next.push(message);
      continue;
    }
    const images = message.content.filter(
      (block): block is ImageContent => block.type === 'image' && Boolean(block.data),
    );
    if (images.length === 0) {
      next.push(message);
      continue;
    }
    const textBlocks = message.content.filter((block): block is TextContent => block.type === 'text');
    next.push({
      ...message,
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
