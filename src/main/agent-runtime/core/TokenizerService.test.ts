import { describe, expect, it, vi } from 'vitest';

const encodeCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('gpt-tokenizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('gpt-tokenizer')>();
  return {
    ...actual,
    encode: (...args: Parameters<typeof actual.encode>) => {
      encodeCalls.count += 1;
      return actual.encode(...args);
    },
  };
});

const { TokenizerService } = await import('./TokenizerService');

describe('TokenizerService', () => {
  it('encodes a long history text once and answers later steps from the cache', () => {
    const tokenizer = new TokenizerService();
    const history = [{ role: 'user', content: 'The capture shows an overdraw spike in the shadow pass. '.repeat(40) }];
    encodeCalls.count = 0;
    const first = tokenizer.countMessagesTokens(history);
    const second = tokenizer.countMessagesTokens([{ ...history[0] }]);
    expect(second).toBe(first);
    expect(encodeCalls.count).toBe(1);
  });

  it('estimates by characters only for text the encoder rejects', () => {
    const tokenizer = new TokenizerService();
    expect(tokenizer.countTokens('头发高光过曝，根因未确认。'.repeat(10))).toBeGreaterThan(100);
    expect(tokenizer.countTokens('<|endoftext|>'.repeat(30))).toBe(Math.ceil(390 / 4));
  });

  describe('replayed reasoning', () => {
    const tokenizer = new TokenizerService();
    const ciphertext = 'gAAAAABx'.repeat(500);
    /** As the providers store it: the host's identity fields beside the wire item, which holds the ciphertext again. */
    const continuation = {
      origin: { providerId: 'provider', endpointHash: 'e'.repeat(64), contractHash: 'c'.repeat(64) },
      integrityHash: 'i'.repeat(64),
      encryptedContent: ciphertext,
      raw: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: ciphertext },
    };
    const reply = (thinking: Record<string, unknown>, outputTokens: number) => ({
      role: 'assistant',
      content: [
        { type: 'thinking', ...thinking },
        { type: 'toolCall', id: 'c1', name: 'rdc_probe', arguments: { event: 12 } },
      ],
      usage: { outputTokens },
    });
    const toolResult = { role: 'toolResult', content: [{ type: 'text', text: 'draw 12 writes the hair target' }] };
    const added = (message: ReturnType<typeof reply>) =>
      tokenizer.countMessagesTokens([message, toolResult]) - tokenizer.countMessagesTokens([toolResult]);

    it('counts the whole reply as the output its provider reported', () => {
      expect(added(reply({ continuation }, 420))).toBe(420);
    });

    it('without a report counts the wire item once and none of the host fields', () => {
      const bare = added(reply({}, 0));
      const sent = Math.ceil(JSON.stringify(continuation.raw).length / 4);
      expect(added(reply({ continuation }, 0)) - bare).toBe(sent);
    });

    it('counts the text a signature is sent with, and reasoning sent as plain text by the tokenizer', () => {
      const bare = added(reply({}, 0));
      const text = '先比较两次绘制的混合状态。';
      expect(added(reply({ text, continuation: { signature: 's'.repeat(400) } }, 0)) - bare).toBe(
        tokenizer.countTokens(text) + 100,
      );
      expect(added(reply({ text, continuation: { reasoningContent: text } }, 0)) - bare).toBe(
        tokenizer.countTokens(text),
      );
    });

    it('counts nothing for reasoning that is never sent back', () => {
      const bare = reply({}, 420);
      expect(added(reply({ text: 'long private reasoning '.repeat(200) }, 420))).toBe(added(bare));
    });
  });
});
