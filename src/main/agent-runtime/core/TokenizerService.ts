/**
 * TokenizerService — 基于 gpt-tokenizer 的真实 Token 计数服务。
 *
 * 包装 gpt-tokenizer 的 `encode`，按文本缓存计数；编码失败时回退到字符估算。
 *
 * countMessagesTokens 按下一次请求真正发送的内容计数（规则见 docs/contracts/runtime-kernel.md）：text、image（尺寸估算）、
 * toolCall（名称 + JSON 参数）与会送回的推理。带推理制品且有实报输出的回复，整条按实报计。
 * Opaque continuation 只按字节计量，绝不解读或升格为可读 thinking。
 */

import { encode } from 'gpt-tokenizer';
import { estimateBase64ImageTokens } from '../../runtime/imageTokens';
import type { ProviderContinuationArtifact } from './types';

/** 字符估算：4 characters ≈ 1 token（回退方案）。 */
const CHAR_PER_TOKEN = 4;

/** Texts shorter than this encode faster than a cache lookup pays back. */
const CACHE_MIN_CHARS = 256;
/** The cache keeps its keys alive, so it is bounded by the characters it holds rather than by entry count. */
const CACHE_MAX_CHARS = 16_000_000;
const CACHE_MAX_TEXT_CHARS = CACHE_MAX_CHARS / 8;

type ContentBlock = Record<string, unknown>;

/** A message as it is counted: a conversation message, or any part of one with the same fields. */
export interface CountedMessage {
  role: string;
  content?: unknown;
  usage?: { outputTokens?: number };
}

const opaqueTokens = (payload: string): number => Math.ceil(payload.length / CHAR_PER_TOKEN);

const isReplayedReasoning = (block: ContentBlock): boolean => block.type === 'thinking' && Boolean(block.continuation);

/**
 * A reply whose reasoning goes back with it, at the size its provider reported: the provider charges the reasoning it
 * gets back as it charged producing it, and the stored ciphertext's length says little about that.
 */
function reportedReplyTokens(message: CountedMessage): number | undefined {
  const reported = message.usage?.outputTokens;
  if (message.role !== 'assistant' || !reported || !Array.isArray(message.content)) return undefined;
  return (message.content as ContentBlock[]).some(isReplayedReasoning) ? reported : undefined;
}

export class TokenizerService {
  /**
   * Token counts by text, least recently used first. A turn counts its whole history before every request; the
   * history is the same strings each step, so each text is encoded once and later steps cost a lookup. There is one
   * encoding (gpt-tokenizer's default), so the text alone is the key.
   */
  private readonly counts = new Map<string, number>();
  private cachedChars = 0;

  /**
   * 计算文本的 token 数。
   * 用 gpt-tokenizer 精确计数（按文本缓存），编码失败时回退到字符估算。
   */
  countTokens(text: string): number {
    if (!text) return 0;
    try {
      return this.encodedLength(text);
    } catch {
      // gpt-tokenizer rejects texts that contain special tokens; those are estimated.
      return Math.ceil(text.length / CHAR_PER_TOKEN);
    }
  }

  private encodedLength(text: string): number {
    if (text.length < CACHE_MIN_CHARS || text.length > CACHE_MAX_TEXT_CHARS) return encode(text).length;
    const cached = this.counts.get(text);
    if (cached !== undefined) {
      this.counts.delete(text);
      this.counts.set(text, cached);
      return cached;
    }
    const count = encode(text).length;
    this.counts.set(text, count);
    this.cachedChars += text.length;
    for (const oldest of this.counts.keys()) {
      if (this.cachedChars <= CACHE_MAX_CHARS) break;
      this.counts.delete(oldest);
      this.cachedChars -= oldest.length;
    }
    return count;
  }

  /** 计算多条消息的总 token 数（含消息格式开销；实报的回复已包含它）。 */
  countMessagesTokens(messages: readonly CountedMessage[]): number {
    let total = 0;
    for (const msg of messages) {
      const reported = reportedReplyTokens(msg);
      if (reported !== undefined) {
        total += reported;
        continue;
      }
      // 每条消息约 4 token 的格式开销
      total += 4;
      const content = msg.content;
      if (typeof content === 'string') {
        total += this.countTokens(content);
      } else if (Array.isArray(content)) {
        for (const block of content as ContentBlock[]) {
          total += this.countBlockTokens(block);
        }
      }
    }
    // 每次请求约 2 token 的开销
    total += 2;
    return total;
  }

  private countBlockTokens(block: ContentBlock): number {
    if (block.type === 'text' && typeof block.text === 'string') {
      return this.countTokens(block.text);
    }
    if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      return estimateBase64ImageTokens(block.mimeType, block.data);
    }
    if (block.type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : '';
      let argsText = '';
      try {
        argsText = block.arguments === undefined ? '' : JSON.stringify(block.arguments);
      } catch {
        argsText = '';
      }
      return this.countTokens(name + argsText);
    }
    // Reasoning without a continuation is never sent back.
    return isReplayedReasoning(block) ? this.replayedReasoningTokens(block) : 0;
  }

  /** The one form a provider gets its reasoning back in; the artifact's identity and integrity fields are never sent. */
  private replayedReasoningTokens(block: ContentBlock): number {
    const { raw, reasoningContent, signature, thoughtSignature, encryptedContent, redactedContent, opaqueState } =
      block.continuation as Partial<ProviderContinuationArtifact>;
    if (raw) return opaqueTokens(JSON.stringify(raw));
    if (reasoningContent) return this.countTokens(reasoningContent);
    const signed = signature ?? thoughtSignature;
    // A signature is sent with the text it signs.
    if (signed) return this.countTokens(typeof block.text === 'string' ? block.text : '') + opaqueTokens(signed);
    return opaqueTokens(encryptedContent ?? redactedContent ?? opaqueState ?? '');
  }
}

/**
 * The thread's one counter. Every caller on a thread shares its cache, so a history counted for the turn is not counted
 * again for the context report; the turn-preparation worker has its own, being another thread.
 */
export const tokenizerService = new TokenizerService();
