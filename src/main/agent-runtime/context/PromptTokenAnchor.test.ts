import { describe, expect, it, vi } from 'vitest';
import { ContextManager, convertAgentMessagesToLlm } from '../agent/ContextManager';
import { PromptTokenAnchor } from './PromptTokenAnchor';
import { RecoverableContextWindow } from './RecoverableContextWindow';
import type { AgentMessage, AssistantMessage, Message, ToolResultMessage, UserMessage } from '../core/types';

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
  it('anchors on durable window, ignores split tool-result images as ephemeral, and tracks tail + overhead deltas', () => {
    let overhead = 3_000;
    const estimateMessages = (msgs: AgentMessage[]) => msgs.reduce((sum, m) => sum + textLength(m), 0);
    const estimateLlmMessages = (msgs: Message[]) => msgs.reduce((sum, m) => sum + textLength(m), 0);
    const anchor = new PromptTokenAnchor({
      estimateMessages,
      estimateLlmMessages,
      convertToLlm: convertAgentMessagesToLlm,
      estimateOverhead: () => overhead,
    });

    const durableWindow: AgentMessage[] = [user('inspect frame'), imageToolResult('call-1')];
    // Before any provider response, falls back to local overhead + durable estimate.
    expect(anchor.predictWindowPromptTokens(durableWindow)).toBe(3_000 + estimateMessages(durableWindow));

    anchor.recordTransformResult(durableWindow);
    // convertAgentMessagesToLlm splits `imageToolResult` into 2 LLM messages (total 3). Append 1 ephemeral hint -> 4.
    const ephemeral: UserMessage = user('ephemeral reminder');
    const requestMessages = convertAgentMessagesToLlm([...durableWindow, ephemeral]);
    expect(requestMessages).toHaveLength(4);

    anchor.recordCommittedRequest('req-1', requestMessages);
    anchor.observeResponseUsage('req-1', 10_000);

    // Durable input anchor equals reported minus ONLY the trailing ephemeral message, NOT the split image bridge.
    const expectedDurableAnchor = 10_000 - estimateLlmMessages([ephemeral]);
    expect(anchor.predictWindowPromptTokens(durableWindow)).toBe(expectedDurableAnchor);

    // Append a new message and activate extra tool schema tokens.
    const nextWindow: AgentMessage[] = [...durableWindow, assistant('Checking shader pass')];
    const tailDelta = estimateMessages([nextWindow[2]]);
    overhead = 3_500; // +500 schema growth
    expect(anchor.predictWindowPromptTokens(nextWindow)).toBe(expectedDurableAnchor + 500 + tailDelta);

    // resolveMaxTokens path also adds trailing ephemeral tokens for the current request.
    anchor.recordTransformResult(nextWindow);
    const nextEphemeral = user('trailing note');
    const nextLlm = convertAgentMessagesToLlm([...nextWindow, nextEphemeral]);
    expect(anchor.predictForLlmMessages(nextLlm)).toBe(
      expectedDurableAnchor + 500 + tailDelta + estimateLlmMessages([nextEphemeral]),
    );
  });

  it('ignores non-positive provider inputTokens and falls back to local estimation after compaction replacement', () => {
    const estimateMessages = (msgs: AgentMessage[]) => msgs.length * 100;
    const estimateLlmMessages = (msgs: Message[]) => msgs.length * 100;
    const anchor = new PromptTokenAnchor({
      estimateMessages,
      estimateLlmMessages,
      convertToLlm: convertAgentMessagesToLlm,
      estimateOverhead: () => 500,
    });

    const original: AgentMessage[] = [user('start'), assistant('step 1'), assistant('step 2')];
    anchor.recordTransformResult(original);
    anchor.recordCommittedRequest('req-1', convertAgentMessagesToLlm(original));
    anchor.observeResponseUsage('req-1', 4_000);
    expect(anchor.predictWindowPromptTokens(original)).toBe(4_000);

    // Zero or negative provider inputTokens must not overwrite the existing valid anchor.
    const extended: AgentMessage[] = [...original, assistant('step 3')];
    anchor.recordTransformResult(extended);
    anchor.recordCommittedRequest('req-2', convertAgentMessagesToLlm(extended));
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
    anchor.recordCommittedRequest('req-3', convertAgentMessagesToLlm(compacted));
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
      convertToLlm: convertAgentMessagesToLlm,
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
      anchor.recordCommittedRequest(reqId, convertAgentMessagesToLlm(res.messages));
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
      convertToLlm: convertAgentMessagesToLlm,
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
      anchor.recordCommittedRequest(`req-${step}`, convertAgentMessagesToLlm(res.messages));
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
        convertToLlm: convertAgentMessagesToLlm,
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
    observed.recordCommittedRequest('req-1', convertAgentMessagesToLlm(original));
    observed.observeResponseUsage('req-1', 4_000);
    observed.adoptWindow(installed, 1_500);
    expect(observed.predictWindowPromptTokens(installed)).toBe(1_500);
    expect(observed.predictWindowPromptTokens([...installed, assistant('next')])).toBe(1_600);
  });

  it('computes tail size from provider prefix deltas at observed step boundaries and falls back otherwise', () => {
    const anchor = new PromptTokenAnchor({
      estimateMessages: (msgs) => msgs.length * 3_000, // 3x inflated locally
      estimateLlmMessages: (msgs) => msgs.length * 3_000,
      convertToLlm: convertAgentMessagesToLlm,
      estimateOverhead: () => 3_000,
    });

    const step1: AgentMessage[] = [user('u0'), assistant('a1')];
    anchor.recordTransformResult(step1);
    anchor.recordCommittedRequest('r1', convertAgentMessagesToLlm(step1));
    anchor.observeResponseUsage('r1', 3_000); // actual prompt at index 2 = 3,000

    const step2: AgentMessage[] = [...step1, assistant('a2'), assistant('a3')];
    anchor.recordTransformResult(step2);
    anchor.recordCommittedRequest('r2', convertAgentMessagesToLlm(step2));
    anchor.observeResponseUsage('r2', 5_000); // actual prompt at index 4 = 5,000 -> [a2, a3] is 2,000 real tokens

    // Observed split boundary at index 2 uses provider delta: 5,000 - 3,000 = 2,000 (not 6,000 local)!
    expect(anchor.estimateTailTokens(step2, 2)).toBe(2_000);
    // Unobserved split index before earliest observed boundary falls back to local estimation: 3 * 3,000 = 9,000.
    expect(anchor.estimateTailTokens(step2, 1)).toBe(9_000);
  });
});
