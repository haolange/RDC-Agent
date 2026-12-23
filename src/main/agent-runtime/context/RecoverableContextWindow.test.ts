import { describe, expect, it, vi } from 'vitest';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { COMPACTION_RETAIN_TAIL_RATIO, RecoverableContextWindow } from './RecoverableContextWindow';
import type { AgentMessage, AssistantMessage, ToolResultMessage, UserMessage } from '../core/types';

vi.mock('../../runtime/ScopedResourceResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtime/ScopedResourceResolver')>();
  return { ...actual, hashScopedResource: vi.fn(actual.hashScopedResource) };
});

const user = (content: string): UserMessage => ({ role: 'user', content, timestamp: 1 });
const assistant = (text: string): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  model: 'fixture',
  provider: 'fixture',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  timestamp: 2,
  stopReason: 'stop',
});
const history = (): AgentMessage[] => [
  user('Preserve normal highlights; unknown cause'),
  ...Array.from({ length: 12 }, (_, i) => assistant(`${i}: ${'evidence '.repeat(30)}`)),
  user('only the tear duct'),
  assistant('next'),
];
const estimate = (messages: AgentMessage[]) =>
  JSON.stringify(messages.map((message) => ('content' in message ? message.content : message))).length;
function setup() {
  const saved: AgentMessage[][] = [];
  const save = vi.fn(async (messages: AgentMessage[]) => {
    saved.push(structuredClone(messages));
    return { uri: 'session://tool-outputs/source.json', hash: 'hash', context: '{}' };
  });
  const generate = vi.fn(
    async (_messages: AgentMessage[], _checkpoint: { uri: string; hash: string; context: string }) => ({
      ...user('Qualified conclusion; original source available'),
      derivedContext: { viewId: 'view', handoffId: 'handoff', sourceHash: 'hash' },
    }),
  );
  const verify = vi.fn(async () => {});
  const installed = vi.fn(async () => {});
  return {
    saved,
    save,
    generate,
    verify,
    installed,
    window: new RecoverableContextWindow({ tokenLimit: 1500, estimate, save, generate, verify, installed }),
  };
}
describe('recoverable model window', () => {
  it('saves original middle evidence before generation and retains canonical history', async () => {
    const s = setup();
    const messages = history();
    const original = structuredClone(messages);
    await s.window.prepare(messages);
    expect(s.saved[0]).toContainEqual(messages[6]);
    expect(s.save.mock.invocationCallOrder[0]).toBeLessThan(s.generate.mock.invocationCallOrder[0]);
    expect(s.verify.mock.invocationCallOrder[0]).toBeLessThan(s.installed.mock.invocationCallOrder[0]);
    expect(messages).toEqual(original);
  });
  it('reuses a verified window without repeating a model call', async () => {
    const s = setup();
    const messages = history();
    const first = await s.window.prepare(messages);
    const next = await s.window.prepare([...messages, assistant('new progress')]);
    expect(s.generate).toHaveBeenCalledTimes(1);
    expect(next.messages).toEqual([...first.messages, assistant('new progress')]);
    expect(next.summary).toBeUndefined();
  });
  it('matches the installed window by its message objects, hashing the history only when they changed', async () => {
    const s = setup();
    const messages = history();
    await s.window.prepare(messages);
    const hash = vi.mocked(hashScopedResource);
    hash.mockClear();
    const next = await s.window.prepare([...messages, assistant('new progress')]);
    expect(hash).not.toHaveBeenCalled();

    // The same history read back from disk holds other objects: it is hashed once and still matches.
    const reread = await s.window.prepare([...structuredClone(messages), assistant('new progress')]);
    expect(hash).toHaveBeenCalledTimes(1);
    expect(reread.messages).toEqual(next.messages);
    expect(s.generate).toHaveBeenCalledTimes(1);
  });
  it('pins the initial user requirement throughout an uninterrupted long tool run', async () => {
    const s = setup();
    const messages = history().slice(0, -2);
    const first = await s.window.prepare(messages);
    const second = await s.window.prepare([...messages, assistant('next')]);
    expect(first.messages).toContainEqual(messages[0]);
    expect(second.messages).toContainEqual(messages[0]);
  });
  it("pins the person's latest message, not a later host prompt such as the plan's Execute handoff", async () => {
    const s = setup();
    const personAsk = user('Preserve normal highlights; unknown cause');
    const handoff: UserMessage = {
      ...user('Execute the approved Debugger plan as General.'),
      hostOrigin: 'host-prompt',
    };
    const messages: AgentMessage[] = [
      personAsk,
      ...Array.from({ length: 6 }, (_, i) => assistant(`${i}: ${'evidence '.repeat(30)}`)),
      handoff,
      ...Array.from({ length: 6 }, (_, i) => assistant(`exec ${i}: ${'evidence '.repeat(30)}`)),
    ];
    const result = await s.window.prepare(messages);
    expect(result.messages).toContainEqual(personAsk);
    expect(result.messages).not.toContainEqual(handoff);
  });
  it('archives every original message while sending only the verified window and new originals to the next handoff', async () => {
    const s = setup();
    const messages = history();
    await s.window.prepare(messages);
    const appended = history()
      .slice(1)
      .map((message, index) =>
        message.role === 'assistant' ? assistant(`new ${index}: ${'evidence '.repeat(30)}`) : message,
      );
    await s.window.prepare([...messages, ...appended]);
    expect(s.generate).toHaveBeenCalledTimes(2);
    expect(s.saved[1]).toContainEqual(messages[6]);
    expect(s.saved[1].some((message) => message.role === 'user' && message.derivedContext)).toBe(false);
    const handoffInput = s.generate.mock.calls[1][0] as AgentMessage[];
    expect(handoffInput).toContainEqual(expect.objectContaining({ derivedContext: expect.any(Object) }));
    expect(handoffInput).toContainEqual(appended[0]);
    expect(handoffInput).not.toContainEqual(messages[6]);
    expect(handoffInput.length).toBeLessThan(s.saved[1].length);
  });
  it('compacts from the installed view when the retained tail alone would reach back past it', async () => {
    // A lower threshold (a smaller model, or the setting itself) finds the view too large though little was added.
    let tokenLimit = 6_000;
    const s = setup();
    const window = new RecoverableContextWindow({ ...s, tokenLimit: () => tokenLimit, estimate });
    const messages: AgentMessage[] = [
      user('Preserve normal highlights; unknown cause'),
      ...Array.from({ length: 80 }, (_, i) => assistant(`${i}: ${'evidence '.repeat(10)}`)),
    ];
    const first = await window.prepare(messages);
    const keptAt = messages.indexOf(first.messages[2]!);
    expect(keptAt).toBeGreaterThan(60);

    tokenLimit = 1_500;
    s.generate.mockClear();
    const next = [...messages, assistant('one short step')];
    const second = await window.prepare(next);
    const [handoffInput, , , indices] = s.generate.mock.calls[0]! as unknown as [
      AgentMessage[],
      unknown,
      unknown,
      Array<number | null>,
    ];
    expect(handoffInput[0]).toMatchObject({ derivedContext: expect.any(Object) });
    expect(handoffInput).not.toContainEqual(messages[5]);
    expect(indices[0]).toBeNull();
    expect(handoffInput.slice(1)).toEqual(indices.slice(1).map((index) => next[index!]));
    // The archive covers the history up to the retained tail, so the view can be verified against it later.
    const tail = second.messages.slice(2);
    expect(s.saved.at(-1)).toEqual(next.slice(0, next.length - tail.length));
    expect(tail).toEqual(next.slice(-tail.length));
  });
  it('invalidates a cached prefix when a user correction replaces old input', async () => {
    const s = setup();
    const messages = history();
    await s.window.prepare(messages);
    messages[0] = user('Correction: do not change iris shading');
    await s.window.prepare(messages);
    expect(s.saved[1][0]).toEqual(messages[0]);
    expect(s.generate).toHaveBeenCalledTimes(2);
  });
  it('archives old image blocks and paired tool evidence without mutating them', async () => {
    const s = setup();
    const messages = history();
    messages[3] = {
      ...assistant('inspect'),
      content: [{ type: 'toolCall', id: 'image', name: 'artifact_read', arguments: {} }],
    };
    messages[4] = {
      role: 'toolResult',
      toolCallId: 'image',
      toolName: 'artifact_read',
      content: [{ type: 'image', mimeType: 'image/png', data: 'original-image' }],
      isError: false,
      timestamp: 4,
    };
    await s.window.prepare(messages);
    expect(s.saved[0][3]).toEqual(messages[3]);
    expect(s.saved[0][4]).toEqual(messages[4]);
  });
  it('does not install on source verification failure or repeatedly call a model for unchanged input', async () => {
    const s = setup();
    s.verify.mockRejectedValue(new Error('source changed'));
    await expect(s.window.prepare(history())).rejects.toThrow('source changed');
    await expect(s.window.prepare(history())).rejects.toThrow('unchanged source');
    expect(s.installed).not.toHaveBeenCalled();
    expect(s.generate).toHaveBeenCalledTimes(1);
  });
  it('compacts the same unchanged input again after a passing provider failure', async () => {
    const s = setup();
    s.generate.mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }));
    await expect(s.window.prepare(history())).rejects.toThrow('fetch failed');
    await s.window.prepare(history());
    expect(s.generate).toHaveBeenCalledTimes(2);
    expect(s.installed).toHaveBeenCalledOnce();
  });
  it('does not invoke generation after failed source persistence', async () => {
    const s = setup();
    s.save.mockRejectedValue(new Error('disk full'));
    await expect(s.window.prepare(history())).rejects.toThrow('disk full');
    expect(s.generate).not.toHaveBeenCalled();
  });
  it('cancels before installation when cancellation arrives during generation', async () => {
    const s = setup();
    const abort = new AbortController();
    s.generate.mockImplementation(async () => {
      abort.abort();
      return { ...user('discard'), derivedContext: { viewId: 'v', handoffId: 'h', sourceHash: 's' } };
    });
    await expect(s.window.prepare(history(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.installed).not.toHaveBeenCalled();
  });
  it('externalizes an oversized first input intact before installing its explicit read reference', async () => {
    const s = setup();
    const input = [user('middle constraint '.repeat(1000))];
    const result = await s.window.prepare(input);
    expect(s.saved[0]).toEqual(input);
    expect(s.generate).not.toHaveBeenCalled();
    expect(JSON.stringify(result.messages)).toContain('Read the original input through artifact_read before');
    expect(s.verify.mock.invocationCallOrder[0]).toBeLessThan(s.installed.mock.invocationCallOrder[0]);
    expect(input[0].content).toBe('middle constraint '.repeat(1000));
  });
});

it('drops pre-checkpoint provider response IDs but retains fresh post-checkpoint continuation', async () => {
  const s = setup();
  const messages = history();
  const retained = { ...assistant('old provider response'), providerState: { value: 'old-response' } as never };
  messages[messages.length - 1] = retained;
  const first = await s.window.prepare(messages);
  expect(first.messages.some((value) => value.role === 'assistant' && value.providerState)).toBe(false);
  expect(retained.providerState).toEqual({ value: 'old-response' });
  const fresh = { ...assistant('new provider response'), providerState: { value: 'new-response' } as never };
  const second = await s.window.prepare([...messages, fresh]);
  expect(second.messages.filter((value) => value.role === 'assistant' && value.providerState)).toEqual([fresh]);
  expect(s.generate).toHaveBeenCalledTimes(1);
});

it('does not announce installation when cancellation arrives during durable candidate persistence', async () => {
  const s = setup();
  const abort = new AbortController();
  const afterInstall = vi.fn();
  s.installed.mockImplementation(async () => {
    abort.abort();
  });
  const window = new RecoverableContextWindow({
    tokenLimit: 1500,
    estimate,
    save: s.save,
    generate: s.generate,
    verify: s.verify,
    installed: s.installed,
    afterInstall,
  });
  await expect(window.prepare(history(), abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(afterInstall).not.toHaveBeenCalled();
});

it('retains a recent tail sized within 25% of budget while preserving complete tool groups and stable indices', async () => {
  expect(COMPACTION_RETAIN_TAIL_RATIO).toBe(0.25);
  const toolCallAssistant = (id: string): AssistantMessage => ({
    ...assistant(`call-${id}`),
    content: [{ type: 'toolCall', id, name: 'rdc_probe', arguments: { id } }],
  });
  const toolRes = (id: string, body = 'ok'): ToolResultMessage => ({
    role: 'toolResult',
    toolCallId: id,
    toolName: 'rdc_probe',
    content: [{ type: 'text', text: body }],
    isError: false,
    timestamp: 3,
  });

  // 16 messages (~110 chars each); budget = 1,000 -> 25% tail budget = 250 chars -> retains last complete [call, result] unit (~200 chars).
  const messages: AgentMessage[] = [
    user('Initial ask ' + 'x'.repeat(80)),
    ...Array.from({ length: 13 }, (_, i) => assistant(`step-${i}: ${'d'.repeat(90)}`)),
    toolCallAssistant('tc-last'),
    toolRes('tc-last', 'r'.repeat(60)),
  ];

  const sourceIndicesSeen: Array<Array<number | null> | undefined> = [];
  const window = new RecoverableContextWindow({
    tokenLimit: 1_000,
    estimate,
    save: async () => ({ uri: 'session://tool-outputs/src.json', hash: 'h', context: '{}' }),
    generate: async (_src, _ckpt, _sig, sourceIndices) => {
      sourceIndicesSeen.push(sourceIndices);
      return {
        ...user('compact summary'),
        derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 's1' },
      };
    },
    verify: async () => {},
  });

  const first = await window.prepare(messages);
  // Last tool group [messages[14], messages[15]] must stay paired and within ~25% tail budget.
  expect(first.messages).toContainEqual(messages[14]);
  expect(first.messages).toContainEqual(messages[15]);
  expect(estimate(first.messages.slice(-2))).toBeLessThanOrEqual(1_000 * COMPACTION_RETAIN_TAIL_RATIO);

  // Trigger secondary compaction: prior summary stays unindexed (null) and retained messages keep original #N.
  const more: AgentMessage[] = [
    ...messages,
    ...Array.from({ length: 10 }, (_, i) => assistant(`more-${i}: ${'e'.repeat(90)}`)),
  ];
  await window.prepare(more);
  expect(sourceIndicesSeen[1]?.[0]).toBeNull();
  expect(sourceIndicesSeen[1]).toContain(0); // pinned lastUser index preserved
  expect(sourceIndicesSeen[1]).toContain(14);
  expect(sourceIndicesSeen[1]).toContain(15);
  expect(sourceIndicesSeen[1]).toContain(16);
});

it('degrades to minimal non-splitting tail instead of failing when 25% tail plus summary exceeds budget', async () => {
  const unitEstimate = (msgs: AgentMessage[]) =>
    msgs.reduce((sum, msg) => sum + (msg.role === 'user' && msg.derivedContext ? 600 : 120), 0);
  const messages: AgentMessage[] = [user('goal'), ...Array.from({ length: 12 }, (_, i) => assistant(`item-${i}`))];
  // triggerLimit = 900 -> 25% = 225 keeps two items by tailTokens (220). The candidate counts that tail as measured:
  // summary (600) + pinned user (120) + tail (220) = 940 > 900 on the first pass, so it degrades to the minimal
  // tail [messages[12]]: 600 + 120 + 110 = 830 <= 900 and succeeds without error.
  let callCount = 0;
  const window = new RecoverableContextWindow({
    tokenLimit: 900,
    estimate: unitEstimate,
    tailTokens: (msgs, start) => (msgs.length - start) * 110, // leads selectRetainedTailStart to pick 2 items (220 <= 225)
    save: async () => ({ uri: 'session://tool-outputs/src.json', hash: 'h', context: '{}' }),
    generate: async () => {
      callCount += 1;
      return {
        ...user('summary'),
        derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 's1' },
      };
    },
    verify: async () => {},
  });

  const result = await window.prepare(messages);
  expect(callCount).toBe(2);
  expect(result.messages.at(-1)).toEqual(messages.at(-1));
  expect(unitEstimate(result.messages)).toBeLessThanOrEqual(900);
});
