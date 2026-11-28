import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFailClosedProviderContracts } from '@shared/provider-catalog/providerContracts';
import { createContinuationArtifact } from '../reasoning/ContinuationArtifacts';
import { createProviderStateRef } from '../reasoning/ProviderStateRefs';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { conversationHistoryStore, sessionContextStore } from '../../sessions/store/sessionStores';
import {
  canonicalizeTerminalContextMessages,
  filterSessionContextMessageArtifacts,
  SessionContextJournal,
  type SessionContextTurnEntry,
} from './SessionContextJournal';
import type { AssistantMessage, Message } from '../core/types';
import type { ConversationMessage } from '@shared/types/conversation';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { ProviderContractBundle } from '@shared/provider-catalog/modelManifestSchema';

afterEach(() => vi.restoreAllMocks());

type PlanOptions = {
  providerId: string;
  adapterId: RequestPlan['adapterId'];
  protocol: RequestPlan['route']['protocol'];
  modelId: string;
  carrier: ProviderContractBundle['reasoning']['carrier'];
  continuation: ProviderContractBundle['reasoning']['continuation'];
  artifactPolicy: ProviderContractBundle['toolLoop']['artifactPolicy'];
  artifactScope: ProviderContractBundle['toolLoop']['artifactScope'];
  compatibilityGroup: string;
};

function createPlan(options: PlanOptions): RequestPlan {
  const fallback = createFailClosedProviderContracts(options.protocol);
  const contracts: ProviderContractBundle = {
    ...fallback,
    protocolDialect: options.protocol,
    protocolVersion: 'test-protocol',
    compatibilityGroup: options.compatibilityGroup,
    reasoning: {
      semantic: options.carrier === 'reasoning-content' ? 'raw' : 'opaque',
      source: 'test-contract',
      displayLabel: options.carrier === 'reasoning-content' ? 'Raw reasoning' : 'Provider reasoning',
      carrier: options.carrier,
      artifactFormat: options.compatibilityGroup,
      artifactVersion: 'v1',
      compatibilityGroup: options.compatibilityGroup,
      continuation: options.continuation,
    },
    toolLoop: {
      artifactPolicy: options.artifactPolicy,
      artifactScope: options.artifactScope,
      ordering: 'provider-native',
      modelSwitch: 'pin-until-terminal',
    },
  };
  return createTestRequestPlan({
    providerId: options.providerId,
    adapterId: options.adapterId,
    catalogRevision: 'catalog-a',
    routeRevision: 'route-a',
    selectedModelId: options.modelId,
    effectiveModelId: options.modelId,
    appliedBindingIds: [],
    route: {
      protocol: options.protocol,
      baseUrl: 'https://example.test',
      source: 'catalog',
      contracts,
    },
    contracts,
    headers: {},
    bodyPatch: {},
    contextBudgetTokens: 128_000,
    contextMode: 'normal',
    contextWindowTokens: 128_000,
    activeTierId: 'default',
    fastMode: false,
    reasoningWire: {
      selection: 'off',
      control: {
        kind: 'none',
        supportsOff: true,
        levels: [],
        defaultSelection: 'off',
        wireProfile: { kind: 'none' },
      },
    },
  });
}

const responsesPlan = createPlan({
  providerId: 'openai',
  adapterId: 'openai-responses',
  protocol: 'OpenAIResponses',
  modelId: 'gpt-5',
  carrier: 'reasoning-item',
  continuation: 'exact-execution',
  artifactPolicy: 'preserve-exact',
  artifactScope: 'all-assistant-turns',
  compatibilityGroup: 'openai-responses-family',
});

function providerManagedResponsesPlan(): RequestPlan {
  const contracts: ProviderContractBundle = {
    ...responsesPlan.contracts,
    reasoning: {
      ...responsesPlan.contracts.reasoning,
      continuation: 'provider-managed',
    },
    toolLoop: {
      ...responsesPlan.contracts.toolLoop,
      artifactPolicy: 'provider-managed',
      artifactScope: 'provider-managed',
    },
    state: {
      supportedModes: ['local-stateless', 'provider-managed'],
      defaultMode: 'provider-managed',
      carrier: 'previous-response-id',
      retention: 'provider',
      crossModel: 'never',
    },
  };
  return {
    ...responsesPlan,
    contracts,
    route: { ...responsesPlan.route, contracts },
    statePlan: {
      mode: 'provider-managed',
      carrier: 'previous-response-id',
      store: true,
      reuseProviderState: true,
    },
    executionIdentity: {
      ...responsesPlan.executionIdentity,
      stateMode: 'provider-managed',
    },
  };
}

const anthropicPlan = createPlan({
  providerId: 'anthropic',
  adapterId: 'anthropic-messages',
  protocol: 'AnthropicMessages',
  modelId: 'claude',
  carrier: 'signed-content-block',
  continuation: 'exact-execution',
  artifactPolicy: 'preserve-exact',
  artifactScope: 'tool-call-turn',
  compatibilityGroup: 'anthropic-messages-family',
});

const reasoningContentPlan = createPlan({
  providerId: 'deepseek',
  adapterId: 'openai-compatible',
  protocol: 'OpenAICompatibleChatCompletions',
  modelId: 'deepseek-v4-pro',
  carrier: 'reasoning-content',
  continuation: 'same-provider-model',
  artifactPolicy: 'preserve-reasoning-content',
  artifactScope: 'all-assistant-turns',
  compatibilityGroup: 'deepseek-reasoning-family',
});

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    provider: 'openai',
    model: 'gpt-5',
    content,
    usage,
    stopReason: 'stop',
    timestamp: 1,
  };
}

function encryptedAssistant(plan = responsesPlan): AssistantMessage {
  return assistant([
    {
      type: 'thinking',
      kind: 'opaque',
      source: 'openai-responses-encrypted',
      visibility: 'hidden',
      continuation: createContinuationArtifact(plan, {
        type: 'reasoning',
        encryptedContent: 'protected',
      }),
    },
  ]);
}

function entry(overrides: Partial<SessionContextTurnEntry> = {}): SessionContextTurnEntry {
  return {
    turnId: 'turn-1',
    userMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    branchId: 'branch-root',
    agentId: 'ask',
    executionIdentity: responsesPlan.executionIdentity,
    controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
    status: 'complete',
    messages: [],
    createdAt: 1,
    completedAt: 2,
    ...overrides,
  };
}

describe('SessionContextJournal v2', () => {
  it.each(['只读调查。', '最多替换两次。', '调查画面异常。'])(
    'restores the original request and the planning Agent’s estimate as distinct sources: %s',
    (request) => {
      const plan = '预计做四次检查。';
      const user = { role: 'user' as const, content: request, timestamp: 1 };
      const estimate = assistant([{ type: 'text', text: plan }]);
      vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([
        entry({ agentId: 'debugger', messages: [user, estimate] }),
      ]);
      const restored = new SessionContextJournal().materialize('session-1', ['turn-1'], responsesPlan);
      expect(restored.messages).toEqual([user, estimate]);
    },
  );
  it('replays an exact artifact only for the matching execution identity', () => {
    const exact = filterSessionContextMessageArtifacts(encryptedAssistant(), responsesPlan);
    expect(exact.replayed).toBe(1);
    expect(exact.filtered).toBe(0);
    expect(exact.decisions).toMatchObject([{ action: 'replay', reason: 'exact-execution' }]);

    const changedModel = createPlan({
      ...{
        providerId: 'openai',
        adapterId: 'openai-responses' as const,
        protocol: 'OpenAIResponses' as const,
        carrier: 'reasoning-item' as const,
        continuation: 'exact-execution' as const,
        artifactPolicy: 'preserve-exact' as const,
        artifactScope: 'all-assistant-turns' as const,
        compatibilityGroup: 'openai-responses-family',
      },
      modelId: 'gpt-5-mini',
    });
    const changed = filterSessionContextMessageArtifacts(encryptedAssistant(), changedModel);
    expect(changed.filtered).toBe(1);
    expect(changed.decisions).toMatchObject([{ action: 'drop', reason: 'execution-mismatch' }]);
  });

  it('drops a tampered artifact even when route identity still matches', () => {
    const message = encryptedAssistant();
    const block = message.content[0];
    if (block.type !== 'thinking' || !block.continuation) throw new Error('fixture failed');
    block.continuation.encryptedContent = 'tampered';
    const result = filterSessionContextMessageArtifacts(message, responsesPlan);
    expect(result.filtered).toBe(1);
    expect(result.decisions).toMatchObject([{ action: 'drop', reason: 'invalid-integrity' }]);
  });

  it('preserves compatible provider state without leaking it across provider boundaries', () => {
    const sourcePlan = providerManagedResponsesPlan();
    const providerState = createProviderStateRef(sourcePlan, 'response_1');
    const message: AssistantMessage = {
      ...assistant([{ type: 'text', text: 'portable semantic answer' }]),
      providerState,
    };

    const compatible = filterSessionContextMessageArtifacts(message, sourcePlan);
    expect((compatible.message as AssistantMessage).providerState).toEqual(providerState);

    const incompatibleTarget: RequestPlan = {
      ...sourcePlan,
      executionIdentity: {
        ...sourcePlan.executionIdentity,
        endpointHash: 'different-endpoint',
        fingerprint: 'different-execution',
      },
    };
    const incompatible = filterSessionContextMessageArtifacts(message, incompatibleTarget);
    expect(incompatible.message).not.toHaveProperty('providerState');
    expect(message.providerState).toEqual(providerState);
  });

  it('persists cross-turn continuation artifacts verbatim and drops turn-scoped ones', () => {
    const readable = createContinuationArtifact(reasoningContentPlan, {
      type: 'reasoning_content',
      reasoningContent: 'required continuation',
    });
    const toolTurnScoped = createContinuationArtifact(anthropicPlan, {
      type: 'thinking',
      signature: 'anthropic-signature',
    });
    const canonical = canonicalizeTerminalContextMessages([
      assistant([
        {
          type: 'thinking',
          text: 'display copy must not be persisted',
          kind: 'raw',
          source: 'deepseek-raw',
          visibility: 'raw-collapsed',
          continuation: readable,
        },
        ...encryptedAssistant().content,
        {
          type: 'thinking',
          kind: 'opaque',
          source: 'anthropic-thinking',
          visibility: 'hidden',
          continuation: toolTurnScoped,
        },
        { type: 'text', text: 'final' },
      ]),
    ]);
    const content = (canonical[0] as AssistantMessage).content;
    const thinkingBlocks = content.filter((block) => block.type === 'thinking');
    // 可读 reasoning-content 与 opaque encrypted 都是 all-assistant-turns，整体落盘。
    expect(thinkingBlocks).toHaveLength(2);
    expect(thinkingBlocks[0]).toMatchObject({
      text: undefined,
      continuation: { carrier: 'reasoning-content', reasoningContent: 'required continuation' },
    });
    expect(thinkingBlocks[1]).toMatchObject({
      continuation: { encryptedContent: 'protected' },
    });
    // 落盘的 opaque 制品必须能通过完整性回放校验（verbatim，未被裁剪）。
    const persisted = filterSessionContextMessageArtifacts(canonical[0], responsesPlan);
    expect(
      persisted.decisions.some((decision) => decision.action === 'replay' && decision.reason === 'exact-execution'),
    ).toBe(true);
    // tool-call-turn scope 的制品不落盘；thinking 展示文案不落盘。
    expect(JSON.stringify(canonical)).not.toContain('anthropic-signature');
    expect(JSON.stringify(canonical)).not.toContain('display copy');
  });

  it('expires optional artifacts outside the retention window but keeps required ones', () => {
    const journal = new SessionContextJournal();
    const optionalPlan = providerManagedResponsesPlan();
    const optionalState = createProviderStateRef(optionalPlan, 'response_old');
    const totalTurns = 10;
    const entries = Array.from({ length: totalTurns }, (_, index) => {
      const optionalAssistant: AssistantMessage = {
        ...assistant([{ type: 'text', text: `optional ${index + 1}` }]),
        providerState: optionalState,
      };
      return entry({
        turnId: `turn-${index + 1}`,
        userMessageId: `user-${index + 1}`,
        assistantMessageId: `assistant-${index + 1}`,
        executionIdentity: optionalPlan.executionIdentity,
        messages: [
          { role: 'user', content: `question ${index + 1}`, timestamp: index + 1 },
          {
            ...optionalAssistant,
            content: [
              {
                type: 'thinking',
                kind: 'opaque',
                source: 'openai-responses-encrypted',
                visibility: 'hidden',
                continuation: createContinuationArtifact(optionalPlan, {
                  type: 'response_state',
                  opaqueState: `state-${index + 1}`,
                }),
              },
            ],
          },
        ],
      });
    });
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue(entries);

    const result = journal.materialize(
      'session-1',
      entries.map((item) => item.turnId),
      optionalPlan,
    );

    expect(result.replayedArtifactCount).toBe(0);
    expect(result.artifactDecisions.filter((decision) => decision.reason === 'retention-expired')).toHaveLength(2);
    expect(result.artifactDecisions.filter((decision) => decision.action === 'provider-managed')).toHaveLength(8);
  });

  it('replays required DeepSeek reasoning after a terminal tool turn into the next user turn', () => {
    const journal = new SessionContextJournal();
    const deepseekChat = createPlan({
      providerId: 'deepseek',
      adapterId: 'openai-compatible',
      protocol: 'OpenAICompatibleChatCompletions',
      modelId: 'deepseek-v4-pro',
      carrier: 'reasoning-content',
      continuation: 'exact-execution',
      artifactPolicy: 'preserve-reasoning-content',
      artifactScope: 'all-assistant-turns',
      compatibilityGroup: 'deepseek:OpenAICompatibleChatCompletions',
    });
    const deepseekResponses = createPlan({
      providerId: 'deepseek',
      adapterId: 'openai-responses',
      protocol: 'OpenAIResponses',
      modelId: 'deepseek-v4-flash',
      carrier: 'reasoning-item',
      continuation: 'exact-execution',
      artifactPolicy: 'preserve-exact',
      artifactScope: 'all-assistant-turns',
      compatibilityGroup: 'deepseek:OpenAIResponses',
    });
    const deepseekAnthropic = createPlan({
      providerId: 'deepseek',
      adapterId: 'anthropic-messages',
      protocol: 'AnthropicMessages',
      modelId: 'deepseek-v4-pro',
      carrier: 'signed-content-block',
      continuation: 'exact-execution',
      artifactPolicy: 'preserve-exact',
      artifactScope: 'all-assistant-turns',
      compatibilityGroup: 'deepseek:AnthropicMessages',
    });

    const persistAndReplay = (
      plan: RequestPlan,
      payload: { type: string; reasoningContent?: string; raw?: Record<string, unknown>; signature?: string },
    ) => {
      const artifact = createContinuationArtifact(plan, payload);
      const terminal = canonicalizeTerminalContextMessages([
        assistant([
          {
            type: 'thinking',
            kind: 'raw',
            source: 'deepseek-raw',
            visibility: 'raw-collapsed',
            continuation: artifact,
          },
          { type: 'toolCall', id: 'tool-1', name: 'read_file', arguments: { path: 'a.rdc' } },
        ]),
        {
          role: 'toolResult',
          toolCallId: 'tool-1',
          toolName: 'read_file',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: 2,
        },
      ]);
      expect(
        terminal.some(
          (message) =>
            message.role === 'assistant' &&
            message.content.some((block) => block.type === 'thinking' && block.continuation),
        ),
      ).toBe(true);

      vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([
        entry({
          executionIdentity: plan.executionIdentity,
          messages: [{ role: 'user', content: 'inspect', timestamp: 1 }, ...terminal],
        }),
      ]);
      const sameRoute = journal.materialize('session-1', ['turn-1'], plan);
      expect(sameRoute.replayedArtifactCount).toBe(1);
      expect(sameRoute.filteredArtifactCount).toBe(0);
      const thinking = (
        sameRoute.messages.find((message) => message.role === 'assistant') as AssistantMessage
      ).content.find((block) => block.type === 'thinking');
      expect(
        thinking?.continuation?.reasoningContent ?? thinking?.continuation?.raw ?? thinking?.continuation?.signature,
      ).toBeTruthy();

      const dropped = journal.materialize('session-1', ['turn-1'], responsesPlan);
      expect(dropped.replayedArtifactCount).toBe(0);
      expect(dropped.filteredArtifactCount).toBe(1);
    };

    persistAndReplay(deepseekChat, {
      type: 'reasoning_content',
      reasoningContent: 'must echo across user turns',
    });
    persistAndReplay(deepseekResponses, {
      type: 'reasoning',
      raw: { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'responses cot' }] },
    });
    persistAndReplay(deepseekAnthropic, {
      type: 'thinking',
      signature: '',
      reasoningContent: 'anthropic-format thinking',
    });
  });

  it('keeps required artifacts beyond the optional retention window', () => {
    const journal = new SessionContextJournal();
    const totalTurns = 10;
    const entries = Array.from({ length: totalTurns }, (_, index) =>
      entry({
        turnId: `turn-${index + 1}`,
        userMessageId: `user-${index + 1}`,
        assistantMessageId: `assistant-${index + 1}`,
        executionIdentity: reasoningContentPlan.executionIdentity,
        messages: [
          { role: 'user', content: `question ${index + 1}`, timestamp: index + 1 },
          assistant([
            {
              type: 'thinking',
              kind: 'raw',
              source: 'deepseek-raw',
              visibility: 'raw-collapsed',
              continuation: createContinuationArtifact(reasoningContentPlan, {
                type: 'reasoning_content',
                reasoningContent: `required-${index + 1}`,
              }),
            },
          ]),
        ],
      }),
    );
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue(entries);

    const result = journal.materialize(
      'session-1',
      entries.map((item) => item.turnId),
      reasoningContentPlan,
    );
    expect(result.replayedArtifactCount).toBe(10);
    expect(result.artifactDecisions.filter((decision) => decision.reason === 'retention-expired')).toHaveLength(0);
  });

  it('removes dangling tool calls but retains paired tool facts and safe text', () => {
    const messages: Message[] = [
      { role: 'user', content: 'inspect', timestamp: 1 },
      assistant([
        { type: 'text', text: 'I inspected the file.' },
        { type: 'toolCall', id: 'paired', name: 'read_file', arguments: {} },
        { type: 'toolCall', id: 'dangling', name: 'read_file', arguments: {} },
      ]),
      {
        role: 'toolResult',
        toolCallId: 'paired',
        toolName: 'read_file',
        content: [{ type: 'text', text: 'contents' }],
        isError: false,
        timestamp: 2,
      },
    ];
    const canonical = canonicalizeTerminalContextMessages(messages);
    const content = (canonical[1] as AssistantMessage).content;
    expect(content.some((block) => block.type === 'text')).toBe(true);
    expect(content.filter((block) => block.type === 'toolCall').map((block) => block.id)).toEqual(['paired']);
    expect(canonical[2].role).toBe('toolResult');
  });

  it('rejects conflicting duplicate turns and accepts byte-identical retries', () => {
    const journal = new SessionContextJournal();
    const existing = entry();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([existing]);
    const append = vi.spyOn(sessionContextStore, 'appendSessionContextTurn');

    expect(() => journal.append('session-1', existing)).not.toThrow();
    expect(append).not.toHaveBeenCalled();
    expect(() => journal.append('session-1', entry({ status: 'error' }))).toThrow('Conflicting session context entry');
  });

  it('fails closed when a visible turn is missing from the journal', () => {
    const journal = new SessionContextJournal();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([]);
    vi.spyOn(conversationHistoryStore, 'readConversationHistory').mockReturnValue([]);
    expect(() => journal.materialize('session-1', ['missing-turn'], responsesPlan)).toThrow(
      'Session context journal is incomplete',
    );
  });

  it('continues after a process-interrupted turn without promoting partial tool output into context', () => {
    const journal = new SessionContextJournal();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([]);
    const history = [
      {
        id: 'user-1',
        turnId: 'interrupted-turn',
        sessionId: 'session-1',
        projectId: 'project-1',
        role: 'user',
        content: 'Inspect event 42',
        createdAt: 1,
      },
      {
        id: 'assistant-1',
        turnId: 'interrupted-turn',
        sessionId: 'session-1',
        projectId: 'project-1',
        role: 'assistant',
        content: 'Unverified partial answer',
        status: 'error',
        createdAt: 2,
        updatedAt: 3,
        diagnostic: { code: 'CONVERSATION_INTERRUPTED', severity: 'error', userMessage: 'Interrupted' },
      },
    ] as ConversationMessage[];
    vi.spyOn(conversationHistoryStore, 'readConversationHistory').mockReturnValue(history);

    const result = journal.materialize('session-1', ['interrupted-turn'], responsesPlan);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toMatchObject({ role: 'user', content: 'Inspect event 42' });
    expect(JSON.stringify(result.messages)).toContain('interrupted before its context journal committed');
    expect(JSON.stringify(result.messages)).not.toContain('Unverified partial answer');
  });

  it('recovers an interrupted turn that also carries a system notice by selecting messages by role', () => {
    const journal = new SessionContextJournal();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([]);
    const base = { turnId: 'interrupted-turn', sessionId: 'session-1', projectId: 'project-1' };
    vi.spyOn(conversationHistoryStore, 'readConversationHistory').mockReturnValue([
      { ...base, id: 'user-1', role: 'user', content: 'Inspect event 42', createdAt: 1 },
      {
        ...base,
        id: 'notice-1',
        role: 'system',
        content: 'Model switched.',
        status: 'complete',
        createdAt: 1,
        diagnostic: { code: 'MODEL_CONTINUATION_DROPPED', severity: 'warning', userMessage: 'Model switched.' },
      },
      {
        ...base,
        id: 'assistant-1',
        role: 'assistant',
        content: 'Unverified partial answer',
        status: 'error',
        createdAt: 2,
        updatedAt: 3,
        diagnostic: { code: 'CONVERSATION_INTERRUPTED', severity: 'error', userMessage: 'Interrupted' },
      },
    ] as ConversationMessage[]);

    const result = journal.materialize('session-1', ['interrupted-turn'], responsesPlan);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toMatchObject({ role: 'user', content: 'Inspect event 42' });
    expect(JSON.stringify(result.messages)).toContain('interrupted before its context journal committed');
    expect(JSON.stringify(result.messages)).not.toContain('Model switched.');
    expect(JSON.stringify(result.messages)).not.toContain('Unverified partial answer');
  });

  it('does not recover an unrelated missing terminal entry', () => {
    const journal = new SessionContextJournal();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([]);
    vi.spyOn(conversationHistoryStore, 'readConversationHistory').mockReturnValue([
      {
        id: 'user-1',
        turnId: 'missing-turn',
        sessionId: 'session-1',
        projectId: 'project-1',
        role: 'user',
        content: 'Inspect',
        createdAt: 1,
      },
      {
        id: 'assistant-1',
        turnId: 'missing-turn',
        sessionId: 'session-1',
        projectId: 'project-1',
        role: 'assistant',
        content: 'Answer',
        status: 'error',
        createdAt: 2,
      },
    ] as ConversationMessage[]);

    expect(() => journal.materialize('session-1', ['missing-turn'], responsesPlan)).toThrow(
      'Session context journal is incomplete',
    );
  });

  it('keeps semantic messages and paired tool facts while dropping incompatible native state', () => {
    const journal = new SessionContextJournal();
    vi.spyOn(sessionContextStore, 'readSessionContextJournal').mockReturnValue([
      entry({
        messages: [
          { role: 'user', content: 'inspect the capture', timestamp: 1 },
          assistant([
            ...encryptedAssistant().content,
            { type: 'text', text: 'Found one suspicious event.' },
            { type: 'toolCall', id: 'tool-1', name: 'read_file', arguments: { path: 'capture.rdc' } },
          ]),
          {
            role: 'toolResult',
            toolCallId: 'tool-1',
            toolName: 'read_file',
            content: [{ type: 'text', text: 'event facts' }],
            isError: false,
            timestamp: 2,
          },
        ],
      }),
    ]);

    const result = journal.materialize('session-1', ['turn-1'], anthropicPlan);
    expect(result.filteredArtifactCount).toBe(1);
    expect(result.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect((result.messages[1] as AssistantMessage).content).toEqual([
      { type: 'text', text: 'Found one suspicious event.' },
      { type: 'toolCall', id: 'tool-1', name: 'read_file', arguments: { path: 'capture.rdc' } },
    ]);
  });
});
