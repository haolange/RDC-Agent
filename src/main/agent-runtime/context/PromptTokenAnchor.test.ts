import { describe, expect, it, vi } from 'vitest';
import { ContextManager, convertAgentMessagesToLlm } from '../agent/ContextManager';
import { tokenizerService } from '../core/TokenizerService';
import { PromptTokenAnchor } from './PromptTokenAnchor';
import { RecoverableContextWindow } from './RecoverableContextWindow';
import type {
  AgentMessage,
  AssistantMessage,
  Message,
  ProviderContinuationArtifact,
  ToolResultMessage,
  UserMessage,
} from '../core/types';

const user = (content: string): UserMessage => ({ role: 'user', content, timestamp: 1 });

const assistant = (text: string): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  model: 'model',
  provider: 'provider',
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  stopReason: 'stop',
  timestamp: 2,
});

const imageToolResult = (id: string): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'read_image',
  content: [
    { type: 'text', text: 'image loaded' },
    { type: 'image', data: 'aabb', mimeType: 'image/png' },
  ],
  isError: false,
  timestamp: 3,
});

const textLength = (msg: AgentMessage | Message): number => {
  if (!('content' in msg)) return 0;
  return typeof msg.content === 'string' ? msg.content.length : JSON.stringify(msg.content).length;
};

describe('PromptTokenAnchor', () => {
  it('anchors on the window a request sent and tracks appended messages and overhead deltas', () => {
    let overhead = 3_000;
    const estimateMessages = (msgs: AgentMessage[]) => msgs.reduce((sum, m) => sum + textLength(m), 0);
    const estimateLlmMessages = (msgs: Message[]) => msgs.reduce((sum, m) => sum + textLength(m), 0);
    const anchor = new PromptTokenAnchor({ estimateMessages, estimateLlmMessages, estimateOverhead: () => overhead });

    const window: AgentMessage[] = [user('inspect frame'), imageToolResult('call-1')];
    // Before any provider response, falls back to local overhead + window estimate.
    expect(anchor.predictWindowPromptTokens(window)).toBe(3_000 + estimateMessages(window));
    expect(anchor.predictForLlmMessages(convertAgentMessagesToLlm(window))).toBe(
      3_000 + estimateLlmMessages(convertAgentMessagesToLlm(window)),
    );

    anchor.recordTransformResult(window);
    anchor.recordCommittedRequest('req-1');
    anchor.observeResponseUsage('req-1', 10_000);
    expect(anchor.predictWindowPromptTokens(window)).toBe(10_000);

    // Append a new message and activate extra tool schema tokens.
    const nextWindow: AgentMessage[] = [...window, assistant('Checking shader pass')];
    const tailDelta = estimateMessages([nextWindow[2]]);
    overhead = 3_500; // +500 schema growth
    expect(anchor.predictWindowPromptTokens(nextWindow)).toBe(10_000 + 500 + tailDelta);

    // The resolveMaxTokens path predicts the request built from the last window.
    anchor.recordTransformResult(nextWindow);
    expect(anchor.predictForLlmMessages(convertAgentMessagesToLlm(nextWindow))).toBe(10_000 + 500 + tailDelta);
  });

  it('ignores non-positive provider inputTokens and falls back to local estimation after compaction replacement', () => {
    const estimateMessages = (msgs: AgentMessage[]) => msgs.length * 100;
    const estimateLlmMessages = (msgs: Message[]) => msgs.length * 100;
    const anchor = new PromptTokenAnchor({
      estimateMessages,
      estimateLlmMessages,
      estimateOverhead: () => 500,
    });

    const original: AgentMessage[] = [user('start'), assistant('step 1'), assistant('step 2')];
    anchor.recordTransformResult(original);
    anchor.recordCommittedRequest('req-1');
    anchor.observeResponseUsage('req-1', 4_000);
    expect(anchor.predictWindowPromptTokens(original)).toBe(4_000);

    // Zero or negative provider inputTokens must not overwrite the existing valid anchor.
    const extended: AgentMessage[] = [...original, assistant('step 3')];
    anchor.recordTransformResult(extended);
    anchor.recordCommittedRequest('req-2');
    anchor.observeResponseUsage('req-2', 0);
    expect(anchor.predictWindowPromptTokens(extended)).toBe(4_100);

    // Compaction replaces prefix with a derived summary message -> prefix no longer matches -> local fallback.
    const compacted: AgentMessage[] = [
      {
        ...user('[Derived context] summary of steps 1-2'),
        derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 'hash1' },
      },
      assistant('step 3'),
    ];
    expect(anchor.isAnchoredTo(compacted)).toBe(false);
    expect(anchor.predictWindowPromptTokens(compacted)).toBe(500 + estimateMessages(compacted));

    // Next successful provider response re-anchors on the compacted window.
    anchor.recordTransformResult(compacted);
    anchor.recordCommittedRequest('req-3');
    anchor.observeResponseUsage('req-3', 1_200);
    expect(anchor.predictWindowPromptTokens(compacted)).toBe(1_200);
  });

  it('triggers compaction near real threshold under 3x local overestimation instead of prematurely at ~54%', async () => {
    const compactThreshold = 100_000;
    const actualOverhead = 10_000;
    const localOverhead = actualOverhead * 3; // 3x overestimation of static prompt + tools
    const actualTokensPerMsg = 2_500;
    const localTokensPerMsg = actualTokensPerMsg * 3; // 3x overestimation of message tokens (7,500 vs 2,500)
    const msgLimit = Math.max(1, compactThreshold - localOverhead);

    const anchor = new PromptTokenAnchor({
      estimateMessages: (msgs) => msgs.length * localTokensPerMsg,
      estimateLlmMessages: (msgs) => msgs.length * localTokensPerMsg,
      estimateOverhead: () => localOverhead,
    });

    const generate = vi.fn(async () => ({
      ...user('compacted handoff'),
      derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 's1' },
    }));
    let manager!: ContextManager;
    const window = new RecoverableContextWindow({
      tokenLimit: (): number => manager.tokenLimit,
      estimate: (msgs) => manager.estimateTokens(msgs),
      measureOccupancy: (msgs) => anchor.predictWindowPromptTokens(msgs),
      triggerLimit: compactThreshold,
      save: async () => ({ uri: 'session://tool-outputs/src.json', hash: 'h1', context: '{}' }),
      generate,
      verify: async () => {},
    });
    manager = new ContextManager({
      contextTokenLimit: msgLimit,
      measureOccupancy: (msgs) => anchor.predictWindowPromptTokens(msgs),
      triggerLimit: compactThreshold,
      compact: (msgs, signal, onProgress) => window.prepare(msgs, signal, onProgress),
    });

    // Replace default char estimator with the 3x overestimating local tokenizer for this simulation.
    vi.spyOn(manager, 'estimateTokens').mockImplementation((msgs) => msgs.length * localTokensPerMsg);

    const history: AgentMessage[] = [user('initial ask')];
    for (let step = 1; step <= 40; step += 1) {
      if (step > 1) {
        history.push(assistant(`step-${step}`));
      }
      const res = await manager.compress(history);
      anchor.recordTransformResult(res.messages);
      if (res.summary) {
        // Trigger must NOT fire prematurely around ~54% (e.g. 69,000 / 128k).
        // With actualOverhead (10k) + N * 2,500 and tail +7,500 (1 local step), it triggers near ~95k–100k!
        const actualPromptBeforeThisStep = actualOverhead + (history.length - 1) * actualTokensPerMsg;
        expect(actualPromptBeforeThisStep).toBeGreaterThanOrEqual(90_000);
        expect(generate).toHaveBeenCalledTimes(1);
        return;
      }
      const reqId = `req-${step}`;
      anchor.recordCommittedRequest(reqId);
      const actualPromptTokens = actualOverhead + history.length * actualTokensPerMsg;
      anchor.observeResponseUsage(reqId, actualPromptTokens);
    }

    throw new Error('Expected compaction to trigger once anchored prompt approached threshold');
  });

  it('measures the compacted window in provider units and carries the anchor onto it', async () => {
    const compactThreshold = 100_000;
    const overhead = 10_000;
    const actualTokensPerMsg = 2_500;
    const localTokensPerMsg = actualTokensPerMsg * 3;
    const estimate = (msgs: AgentMessage[]) => msgs.length * localTokensPerMsg;

    const anchor = new PromptTokenAnchor({
      estimateMessages: estimate,
      estimateLlmMessages: (msgs) => msgs.length * localTokensPerMsg,
      estimateOverhead: () => overhead,
    });
    const generate = vi.fn(async () => ({
      ...user('compacted handoff'),
      derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 's1' },
    }));
    // The slot wires the same three anchor functions into the window.
    const window = new RecoverableContextWindow({
      tokenLimit: compactThreshold,
      estimate,
      measureOccupancy: (msgs) => anchor.predictWindowPromptTokens(msgs),
      triggerLimit: compactThreshold,
      tailTokens: (msgs, start) => anchor.estimateTailTokens(msgs, start),
      adoptOccupancy: (msgs, tokens) => anchor.adoptWindow(msgs, tokens),
      save: async () => ({ uri: 'session://tool-outputs/src.json', hash: 'h1', context: '{}' }),
      generate,
      verify: async () => {},
    });
    const manager = new ContextManager({
      contextTokenLimit: compactThreshold,
      measureOccupancy: (msgs) => anchor.predictWindowPromptTokens(msgs),
      triggerLimit: compactThreshold,
      compact: (msgs, signal, onProgress) => window.prepare(msgs, signal, onProgress),
    });

    const history: AgentMessage[] = [user('initial ask')];
    const reported: Array<number | undefined> = [];
    let compacted: AgentMessage[] | undefined;
    for (let step = 1; step <= 40 && !compacted; step += 1) {
      if (step > 1) history.push(assistant(`step-${step}`));
      const res = await manager.compress(history, undefined, (progress) => {
        if (progress.status === 'complete') reported.push(progress.tokensAfter);
      });
      anchor.recordTransformResult(res.messages);
      if (res.summary) {
        compacted = res.messages;
        break;
      }
      anchor.recordCommittedRequest(`req-${step}`);
      anchor.observeResponseUsage(`req-${step}`, overhead + history.length * actualTokensPerMsg);
    }
    if (!compacted) throw new Error('Expected compaction to trigger');

    // The retained tail holds 25% of the threshold by provider count: seven observed messages and the unsent one.
    const tail = compacted.slice(2);
    expect(tail).toHaveLength(8);
    const tailTokens = 7 * actualTokensPerMsg + localTokensPerMsg;
    expect(tailTokens).toBe(compactThreshold * 0.25);
    // Summary and pinned input are new to the provider, so only they are estimated locally.
    const occupancy = overhead + 2 * localTokensPerMsg + tailTokens;
    expect(generate).toHaveBeenCalledTimes(1);
    expect(reported).toEqual([occupancy]);
    expect(anchor.predictWindowPromptTokens(compacted)).toBe(occupancy);

    history.push(assistant('after compaction'));
    const next = await manager.compress(history);
    expect(next.summary).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(anchor.predictWindowPromptTokens(next.messages)).toBe(occupancy + localTokensPerMsg);
  });

  it('adopts an installed window only after a provider response has anchored the slot', () => {
    const createAnchor = () =>
      new PromptTokenAnchor({
        estimateMessages: (msgs) => msgs.length * 100,
        estimateLlmMessages: (msgs) => msgs.length * 100,
        estimateOverhead: () => 500,
      });
    const installed: AgentMessage[] = [user('summary'), assistant('kept')];

    const unobserved = createAnchor();
    unobserved.adoptWindow(installed, 1_500);
    expect(unobserved.hasAnchor()).toBe(false);
    expect(unobserved.predictWindowPromptTokens(installed)).toBe(500 + 200);

    const observed = createAnchor();
    const original: AgentMessage[] = [user('start'), assistant('step 1'), assistant('step 2')];
    observed.recordTransformResult(original);
    observed.recordCommittedRequest('req-1');
    observed.observeResponseUsage('req-1', 4_000);
    observed.adoptWindow(installed, 1_500);
    expect(observed.predictWindowPromptTokens(installed)).toBe(1_500);
    expect(observed.predictWindowPromptTokens([...installed, assistant('next')])).toBe(1_600);
  });

  it('computes tail size from provider prefix deltas at observed step boundaries and falls back otherwise', () => {
    const anchor = new PromptTokenAnchor({
      estimateMessages: (msgs) => msgs.length * 3_000, // 3x inflated locally
      estimateLlmMessages: (msgs) => msgs.length * 3_000,
      estimateOverhead: () => 3_000,
    });

    const step1: AgentMessage[] = [user('u0'), assistant('a1')];
    anchor.recordTransformResult(step1);
    anchor.recordCommittedRequest('r1');
    anchor.observeResponseUsage('r1', 3_000); // actual prompt at index 2 = 3,000

    const step2: AgentMessage[] = [...step1, assistant('a2'), assistant('a3')];
    anchor.recordTransformResult(step2);
    anchor.recordCommittedRequest('r2');
    anchor.observeResponseUsage('r2', 5_000); // actual prompt at index 4 = 5,000 -> [a2, a3] is 2,000 real tokens

    // Observed split boundary at index 2 uses provider delta: 5,000 - 3,000 = 2,000 (not 6,000 local)!
    expect(anchor.estimateTailTokens(step2, 2)).toBe(2_000);
    // Unobserved split index before earliest observed boundary falls back to local estimation: 3 * 3,000 = 9,000.
    expect(anchor.estimateTailTokens(step2, 1)).toBe(9_000);
  });

  it('compacts near the real threshold when each step carries long encrypted reasoning, and keeps several steps', async () => {
    const threshold = 40_000;
    const overhead = 5_000;
    const outputTokens = 2_000;
    /** Ten reasoning items a step, each stored with its ciphertext twice and the host's identity fields. */
    const reasoning = (step: number): AssistantMessage['content'] =>
      Array.from({ length: 10 }, (_, item) => {
        const encrypted = `${step}-${item}-`.padEnd(1_100, 'gAAAAABx');
        return {
          type: 'thinking',
          text: '',
          kind: 'opaque',
          source: 'unknown',
          visibility: 'hidden',
          continuation: {
            origin: { contractHash: 'c'.repeat(1_500) },
            encryptedContent: encrypted,
            raw: { type: 'reasoning', summary: [], encrypted_content: encrypted },
          } as unknown as ProviderContinuationArtifact,
        };
      });
    const step = (index: number): AgentMessage[] => [
      {
        ...assistant(''),
        content: [...reasoning(index), { type: 'toolCall', id: `c${index}`, name: 'rdc_probe', arguments: { index } }],
        usage: { inputTokens: 0, outputTokens, totalTokens: outputTokens },
        stopReason: 'toolUse',
      },
      {
        role: 'toolResult',
        toolCallId: `c${index}`,
        toolName: 'rdc_probe',
        content: [{ type: 'text', text: `event ${index}: blend enabled` }],
        isError: false,
        timestamp: 3,
      },
    ];
    /** What the provider charges: a reply at the size it reported, everything else by the tokenizer. */
    const charged = (window: AgentMessage[]) =>
      overhead +
      window.reduce(
        (sum, message) =>
          sum +
          (message.role === 'assistant'
            ? (message as AssistantMessage).usage.outputTokens
            : tokenizerService.countMessagesTokens([message as Message])),
        0,
      );

    const reports: Array<{ tokensBefore?: number; tokensAfter?: number }> = [];
    let manager!: ContextManager;
    const anchor = new PromptTokenAnchor({
      estimateMessages: (messages) => manager.estimateTokens(messages),
      estimateLlmMessages: (messages) => tokenizerService.countMessagesTokens(messages),
      estimateOverhead: () => overhead,
    });
    const window = new RecoverableContextWindow({
      tokenLimit: threshold,
      estimate: (messages) => manager.estimateTokens(messages),
      measureOccupancy: (messages) => anchor.predictWindowPromptTokens(messages),
      triggerLimit: threshold,
      tailTokens: (messages, start) => anchor.estimateTailTokens(messages, start),
      adoptOccupancy: (messages, tokens) => anchor.adoptWindow(messages, tokens),
      save: async () => ({ uri: 'session://tool-outputs/src.json', hash: 'h1', context: '{}' }),
      generate: async () => ({
        ...user('compacted handoff'),
        derivedContext: { viewId: 'v1', handoffId: 'h1', sourceHash: 's1' },
      }),
      verify: async () => {},
    });
    manager = new ContextManager({
      contextTokenLimit: threshold,
      measureOccupancy: (messages) => anchor.predictWindowPromptTokens(messages),
      triggerLimit: threshold,
      compact: (messages, signal, onProgress) => window.prepare(messages, signal, onProgress),
    });

    const history: AgentMessage[] = [user('头发高光过曝，找出根因')];
    let compactions = 0;
    let before = 0;
    for (let index = 1; index <= 60; index += 1) {
      const result = await manager.compress(history, undefined, (progress) => {
        if (progress.status === 'complete') reports.push(progress);
      });
      anchor.recordTransformResult(result.messages);
      if (result.summary) {
        compactions += 1;
        const { tokensBefore = 0, tokensAfter = 0 } = reports.at(-1) ?? {};
        // The step that crossed the line is the only one the provider has not reported yet.
        expect(before + outputTokens).toBeGreaterThan(threshold * 0.95);
        expect(Math.abs(tokensBefore / threshold - 1)).toBeLessThan(0.05);
        expect(Math.abs(tokensAfter / charged(result.messages) - 1)).toBeLessThan(0.05);
        expect(result.messages.filter((message) => message.role === 'assistant').length).toBeGreaterThanOrEqual(4);
      }
      anchor.recordCommittedRequest(`req-${index}`);
      before = charged(result.messages);
      anchor.observeResponseUsage(`req-${index}`, before);
      history.push(...step(index));
    }
    expect(compactions).toBeGreaterThanOrEqual(3);
  });
});
