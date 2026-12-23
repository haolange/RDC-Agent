import { beforeEach, describe, expect, it, vi } from 'vitest';
const execute = vi.hoisted(() => vi.fn());
vi.mock('./CompactionHandoffRuntime', () => ({ executeCompactionHandoff: execute }));
import { encode } from 'gpt-tokenizer';
import { generateCompactionSections, type CompactionSource } from './CompactionHandoffService';
import type { CompactionHandoffRequest, CompactionHandoffRoute } from './CompactionHandoffRuntime';
import type { AgentMessage } from '../core/types';

const plan = (contextWindowTokens: number, maxOutputTokens: number, contextBudgetTokens = contextWindowTokens) =>
  ({ contextWindowTokens, contextBudgetTokens, maxOutputTokens }) as CompactionHandoffRoute['plan'];
const route = {
  sessionId: 'session',
  provider: { id: 'frozen' },
  model: { modelId: 'frozen-model' },
  plan: plan(32_768, 16_000),
  credentialHandle: 'opaque',
} as CompactionHandoffRoute;
const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 1 });
const source = (...messages: AgentMessage[]): CompactionSource => ({ context: '{"tasks":[]}', messages });
const reply = (text: string) => ({ content: [{ type: 'text', text }], usage: { inputTokens: 123, outputTokens: 45 } });
const requests = () => execute.mock.calls.map(([request]) => request as CompactionHandoffRequest);

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue(reply('## Goal\nPreserve normal highlights\n## Critical Context\nIBL remains unverified.'));
});

it('uses the exact frozen route, credentials and signal and returns provider usage', async () => {
  const signal = new AbortController().signal;
  const result = await generateCompactionSections({ ...route, signal }, source(user('original')));
  expect(requests()).toEqual([
    { ...route, signal, maxTokens: 16_000, transcript: expect.stringMatching(/\{"tasks":\[\]\}[^]*\noriginal$/) },
  ]);
  expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 45 });
  expect(result.criticalContext).toContain('IBL remains unverified.');
});

it('gives the handoff the output limit of an ordinary reply, bounded by the room beside the transcript', async () => {
  const limitFor = async (transcript: string) => {
    await generateCompactionSections({ ...route, plan: plan(200_000, 128_000) }, source(user(transcript)));
    return requests().at(-1)!.maxTokens;
  };
  expect(await limitFor('short')).toBe(128_000);
  const crowded = await limitFor('evidence '.repeat(130_000));
  expect(crowded).toBeGreaterThan(8192);
  expect(crowded).toBeLessThan(80_000);
});

it('counts a Chinese transcript by the tokenizer, so its reply still fits beside it', async () => {
  const text = Array.from({ length: 4_000 }, (_, i) => `第${i}步：头发高光过曝，根因还没有确认。`).join('\n');
  await generateCompactionSections({ ...route, plan: plan(200_000, 190_000) }, source(user(text)));
  const [{ maxTokens, transcript }] = requests();
  expect(maxTokens + encode(transcript).length).toBeLessThanOrEqual(200_000);
});

it('compacts a history larger than the window part by part, each part revising the handoff before it', async () => {
  const step = (index: number): AgentMessage[] => [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `call-${index}`, name: 'read', arguments: { index } }],
      model: 'm',
      provider: 'p',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      stopReason: 'toolUse',
      timestamp: index,
    },
    {
      role: 'toolResult',
      toolCallId: `call-${index}`,
      toolName: 'read',
      content: [{ type: 'text', text: `result ${index} ${'evidence '.repeat(900)}` }],
      isError: false,
      timestamp: index,
    },
  ];
  const messages = [user('Keep the tear duct unchanged.'), ...Array.from({ length: 110 }, (_, i) => step(i)).flat()];
  let part = 0;
  // A model that keeps what the earlier handoff told it, as the prompt asks.
  execute.mockImplementation(async ({ transcript }: CompactionHandoffRequest) => {
    part += 1;
    const kept = transcript.includes('Keep the tear duct unchanged.') ? '- Keep the tear duct unchanged.\n' : '';
    return reply(`## Goal\ngoal ${part}\n## Constraints\n${kept}## Critical Context\npart ${part}`);
  });

  const input = { ...route, plan: plan(32_768, 16_000) };
  const result = await generateCompactionSections(input, {
    context: '{"tasks":["task-1"]}',
    messages,
    indices: messages.map((_, index) => index + 40),
  });

  const sent = requests();
  expect(sent.length).toBeGreaterThan(3);
  for (const [index, { transcript, maxTokens }] of sent.entries()) {
    expect(encode(transcript).length + maxTokens).toBeLessThanOrEqual(32_768);
    expect(maxTokens).toBeGreaterThanOrEqual(7_000);
    expect(transcript).toContain('{"tasks":["task-1"]}');
    expect(transcript.includes('[prior-derived-context')).toBe(index > 0);
    if (index > 0) expect(transcript).toContain(`## Goal\ngoal ${index}\n`);
    // Every tool result is sent beside the call it answers.
    for (const [, call] of transcript.matchAll(/toolResult read ok id=(call-\d+)/g))
      expect(transcript).toContain(`toolCall read id=${call} `);
  }
  // Each message is sent exactly once, in order, at its place in the session history.
  const placed = sent.flatMap(({ transcript }) => [...transcript.matchAll(/^\[#(\d+) /gm)].map((match) => +match[1]!));
  expect(placed).toEqual(messages.map((_, index) => index + 40));
  expect(result.objective).toBe(`goal ${sent.length}`);
  expect(result.constraints).toEqual(['Keep the tear duct unchanged.']);
  expect(result.usage).toEqual({ inputTokens: 123 * sent.length, outputTokens: 45 * sent.length });
});

it('stays within the prompt budget of a route whose window is larger than what it accepts as input', async () => {
  const messages = Array.from({ length: 20 }, (_, i) => user(`${i} ${'evidence '.repeat(1_000)}`));
  await generateCompactionSections({ ...route, plan: plan(128_000, 32_000, 16_000) }, source(...messages));
  expect(requests().length).toBeGreaterThan(1);
  for (const { transcript } of requests()) expect(encode(transcript).length).toBeLessThanOrEqual(16_000);
});

it('refuses one message that cannot fit on its own before any provider call', async () => {
  const messages = [user('small'), user('evidence '.repeat(60_000)), user('small')];
  await expect(generateCompactionSections(route, source(...messages))).rejects.toMatchObject({
    code: 'COMPACTION_SOURCE_TOO_LARGE',
  });
  expect(execute).not.toHaveBeenCalled();
});

it('stops at the part that failed', async () => {
  const messages = Array.from({ length: 60 }, (_, i) => user(`${i} ${'evidence '.repeat(1_000)}`));
  execute.mockResolvedValueOnce(reply('## Goal\nfirst')).mockRejectedValueOnce(new Error('provider failed'));
  await expect(generateCompactionSections(route, source(...messages))).rejects.toThrow('provider failed');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('does not invoke the provider after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    generateCompactionSections({ ...route, signal: controller.signal }, source(user('original'))),
  ).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

describe('a model whose own tokenizer counts more than the local one', () => {
  const messages = Array.from({ length: 120 }, (_, index) => user(`step ${index} ${'evidence '.repeat(200)}`));
  /** Refuses what the local count says fits, as a provider does by its own count. */
  const refuseAbove = (limit: number) =>
    execute.mockImplementation(async ({ transcript }: CompactionHandoffRequest) => {
      if (encode(transcript).length > limit) throw new Error('HTTP 400: Your input exceeds the context window.');
      return reply(`## Goal\nsaw ${[...transcript.matchAll(/step \d+/gu)].at(-1)![0]}`);
    });

  it('asks again with less of the history until the model takes it, then finishes the rest', async () => {
    refuseAbove(10_000);
    const result = await generateCompactionSections(route, source(...messages));
    expect(result.objective).toContain('saw step 119');
    const accepted = requests().filter(({ transcript }) => encode(transcript).length <= 10_000);
    expect(requests().length - accepted.length).toBeLessThanOrEqual(2);
    // Every message reached the model exactly once, in order.
    expect(accepted.flatMap(({ transcript }) => transcript.match(/(?<=\n)step \d+(?= evidence)/gu) ?? [])).toEqual(
      messages.map((_, index) => `step ${index}`),
    );
    expect(result.usage.inputTokens).toBe(123 * accepted.length);
  });

  it('reports a source it cannot make small enough, and leaves any other failure as it is', async () => {
    refuseAbove(0);
    await expect(generateCompactionSections(route, source(...messages))).rejects.toThrow('COMPACTION_SOURCE_TOO_LARGE');
    expect(execute.mock.calls.length).toBeLessThan(6);

    execute.mockReset();
    execute.mockRejectedValue(new Error('HTTP 500: internal server error'));
    await expect(generateCompactionSections(route, source(...messages))).rejects.toThrow('HTTP 500');
    expect(execute).toHaveBeenCalledOnce();
  });
});
