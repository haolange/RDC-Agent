/**
 * ContextManager 单元测试。
 */
import { describe, it, expect } from 'vitest';
import { tokenizerService } from '../core/TokenizerService';
import { ContextManager } from './ContextManager';
import type {
  AgentMessage,
  AssistantMessage,
  ProviderContinuationArtifact,
  ToolResultMessage,
  UserMessage,
} from '../core/types';

function user(text: string): UserMessage {
  return { role: 'user', content: text, timestamp: Date.now() };
}

function assistant(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: 'test-model',
    provider: 'test',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function toolResult(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: Date.now(),
  };
}

function createContextManager(config: Partial<ConstructorParameters<typeof ContextManager>[0]> = {}): ContextManager {
  return new ContextManager({
    contextTokenLimit: 64_000,
    ...config,
  });
}

/** A PNG header declaring the given size, padded so its encoded length says nothing about its pixels. */
function pngBase64(width: number, height: number, padding: number): string {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(padding, 0x5a)]).toString('base64');
}

describe('ContextManager', () => {
  it('fails closed when compression has no RequestPlan-derived budget', async () => {
    expect(() => new ContextManager({ contextTokenLimit: 0 })).toThrow('RequestPlan context budget');
  });

  describe('convertToLlm', () => {
    it('应保留 user/assistant/toolResult 消息', () => {
      const cm = createContextManager();
      const msgs: AgentMessage[] = [user('hello'), assistant('hi'), toolResult('tc1', 'shell', 'output')];
      const result = cm.convertToLlm(msgs);
      expect(result).toHaveLength(3);
      expect(result[0].role).toBe('user');
      expect(result[1].role).toBe('assistant');
      expect(result[2].role).toBe('toolResult');
    });

    it("tells the model a host-authored prompt is not the person's words", () => {
      const cm = createContextManager();
      const handoff: UserMessage = {
        role: 'user',
        content: 'Execute the approved Debugger plan as General.',
        hostOrigin: 'host-prompt',
        timestamp: 1,
      };
      const own = user('keep highlights');
      const [person, host] = cm.convertToLlm([own, handoff]);
      expect(person).toEqual(own);
      expect(host?.role === 'user' && typeof host.content === 'string' ? host.content : '').toMatch(
        /^\[Host prompt: .*not the person's own words.*\]\nExecute the approved Debugger plan as General\.$/su,
      );
    });

    it('bridges tool-result images into a following user message', () => {
      const cm = createContextManager();
      const withImage: ToolResultMessage = {
        role: 'toolResult',
        toolCallId: 'img-1',
        toolName: 'read_image',
        content: [
          { type: 'text', text: 'Viewed image frame.png' },
          { type: 'image', data: 'aaa', mimeType: 'image/png' },
        ],
        isError: false,
        timestamp: Date.now(),
      };
      const result = cm.convertToLlm([user('look'), withImage]);
      expect(result).toHaveLength(3);
      expect(result[1]).toMatchObject({
        role: 'toolResult',
        toolName: 'read_image',
      });
      expect(result[1].role === 'toolResult' && result[1].content.every((block) => block.type !== 'image')).toBe(true);
      expect(result[2]).toMatchObject({ role: 'user' });
      expect(result[2].role === 'user' && Array.isArray(result[2].content)).toBe(true);
      if (result[2].role !== 'user' || !Array.isArray(result[2].content)) throw new Error('expected user image bridge');
      expect(result[2].content.some((block) => block.type === 'image')).toBe(true);
    });

    it('应过滤掉自定义消息', () => {
      const cm = createContextManager();
      const custom: AgentMessage = {
        role: 'custom' as AgentMessage['role'],
      } as AgentMessage;
      const msgs: AgentMessage[] = [user('hello'), custom, assistant('ok')];
      const result = cm.convertToLlm(msgs);
      expect(result).toHaveLength(2);
      expect(result[0].role).toBe('user');
      expect(result[1].role).toBe('assistant');
    });
  });

  describe('estimateTokens', () => {
    it('counts conversation messages with the shared tokenizer and skips host-only ones', () => {
      const cm = createContextManager();
      const messages: AgentMessage[] = [user('头发高光过曝'), assistant('先看混合状态')];
      const hostOnly = { role: 'custom' as AgentMessage['role'] } as AgentMessage;
      expect(cm.estimateTokens([...messages, hostOnly])).toBe(
        tokenizerService.countMessagesTokens([
          { role: 'user', content: '头发高光过曝' },
          { role: 'assistant', content: [{ type: 'text', text: '先看混合状态' }] },
        ]),
      );
    });

    it('estimates an image block by its pixels, not its encoded length', () => {
      const tokens = createContextManager().estimateTokens([
        {
          role: 'user',
          content: [{ type: 'image', data: pngBase64(1024, 768, 2_000_000), mimeType: 'image/png' }],
          timestamp: Date.now(),
        },
      ]);
      expect(tokens).toBeGreaterThanOrEqual(768);
      expect(tokens).toBeLessThan(768 + 16);
    });

    it('toolCall arguments 计入 token 数', () => {
      const cm = createContextManager();
      const base: AssistantMessage = assistant('run');
      const withCall: AssistantMessage = {
        ...base,
        content: [
          ...base.content,
          {
            type: 'toolCall',
            id: 'tc1',
            name: 'grep',
            arguments: { pattern: 'a'.repeat(400), path: '/repo/src' },
          },
        ],
      };
      expect(cm.estimateTokens([withCall])).toBeGreaterThan(cm.estimateTokens([base]) + 50);
    });

    it('passes the reported output of a reply whose reasoning is replayed', () => {
      const cm = createContextManager();
      const reply: AssistantMessage = {
        ...assistant('done'),
        content: [
          {
            type: 'thinking',
            text: '',
            kind: 'opaque',
            source: 'unknown',
            visibility: 'hidden',
            continuation: { signature: 'c'.repeat(40_000) } as unknown as ProviderContinuationArtifact,
          },
        ],
        usage: { inputTokens: 1_000, outputTokens: 300, totalTokens: 1_300 },
      };
      expect(cm.estimateTokens([reply]) - cm.estimateTokens([])).toBe(300);
    });
  });

  describe('recoverable model windows', () => {
    it('preserves entire tool results including middle qualifications below the request limit', async () => {
      const text = 'x'.repeat(5000) + ' hypothesis only; not a verified cause';
      const messages = [user('inspect'), toolResult('call', 'read', text)];
      expect((await createContextManager().compress(messages)).messages).toEqual(messages);
    });
    it('does not snip a long sequence of short messages', async () => {
      const messages = Array.from({ length: 100 }, (_, i) => user(`revision ${i}`));
      expect((await createContextManager().compress(messages)).messages).toEqual(messages);
    });
    it('fails without a recoverable service instead of deleting old messages', async () => {
      const messages = [user('x'.repeat(5000)), assistant('later')];
      const original = structuredClone(messages);
      await expect(createContextManager({ contextTokenLimit: 20 }).compress(messages)).rejects.toThrow(
        'CONTEXT_CANNOT_FIT',
      );
      expect(messages).toEqual(original);
    });
    it('never strips user images to fit', async () => {
      const messages = [user('look')];
      messages[0].content = [{ type: 'image', data: 'x'.repeat(4096), mimeType: 'image/png' }];
      await expect(createContextManager({ contextTokenLimit: 20 }).compress(messages)).rejects.toThrow(
        'CONTEXT_CANNOT_FIT',
      );
      expect(messages[0].content).toEqual([{ type: 'image', data: 'x'.repeat(4096), mimeType: 'image/png' }]);
    });
    it('preserves full negative evidence and original error flags', async () => {
      const failed = { ...toolResult('call', 'shell', 'x'.repeat(5000) + ' rollback not confirmed'), isError: true };
      expect((await createContextManager().compress([failed])).messages).toEqual([failed]);
    });
    it('uses a verified candidate supplied by the maintenance service', async () => {
      const compact = async () => ({ messages: [user('qualified checkpoint')], summary: 'saved' });
      expect(await createContextManager({ contextTokenLimit: 20, compact }).compress([user('x'.repeat(5000))])).toEqual(
        { messages: [expect.objectContaining({ content: 'qualified checkpoint' })], summary: 'saved' },
      );
    });
    it('rejects an oversized candidate without a second lossy fallback', async () => {
      const messages = [user('x'.repeat(5000))];
      await expect(
        createContextManager({ contextTokenLimit: 20, compact: async () => ({ messages }) }).compress(messages),
      ).rejects.toThrow('CONTEXT_CANNOT_FIT');
    });
    it('propagates storage failures and retains canonical content', async () => {
      const messages = [user('original revision')];
      await expect(
        createContextManager({
          compact: async () => {
            throw new Error('disk full');
          },
        }).compress(messages),
      ).rejects.toThrow('disk full');
      expect(messages[0].content).toBe('original revision');
    });
    it('rejects a cancelled maintenance result', async () => {
      const controller = new AbortController();
      const cm = createContextManager({
        compact: async (messages) => {
          controller.abort();
          return { messages };
        },
      });
      await expect(cm.compress([user('hello')], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });
  });
});
