import { describe, expect, it, vi } from 'vitest';
import {
  completeProfileTurn,
  type CompleteProfileTurnInput,
  type ConversationTurnRunnerHost,
} from './ConversationTurnRunner';
import type { ConversationMessage, ConversationStreamEvent } from '@shared/types/conversation';

const orchestrator = vi.hoisted(() => ({
  sendProfileMessage: vi.fn(),
  releaseProviderRuntimeCredentials: vi.fn(),
  backgroundSubagents: { beforeParentProviderRequestMessages: vi.fn(() => []) },
}));
const storage = vi.hoisted(() => ({
  updateSession: vi.fn(),
  updateRun: vi.fn(),
  commitConversationTerminal: vi.fn(),
  readConversationHistory: vi.fn(),
}));
vi.mock('../agent-runtime/orchestration/agentRuntimeRoot', () => ({ agentOrchestrator: orchestrator }));
vi.mock('../sessions/store/sessionStores', () => ({ sessionRecordStore: storage, conversationHistoryStore: storage }));
vi.mock('../agent-runtime/attachments/ConversationAttachmentMaterializer', () => ({
  hydrateFrozenUserContent: vi.fn(async () => 'inspect'),
}));
vi.mock('../runtime/RuntimeLogService', () => ({ runtimeLogService: { log: vi.fn() } }));
const investigations = vi.hoisted(() => ({ list: vi.fn((): unknown[] => []) }));
vi.mock('../investigation/InvestigationArtifactService', () => ({
  investigationArtifactService: { snapshot: async () => investigations },
}));
const ledger = vi.hoisted(() => ({ record: vi.fn((_event: unknown) => true) }));
vi.mock('../runtime/LifecycleLedger', () => ({ lifecycleLedger: ledger }));
vi.mock('./approvedPlanExit', () => ({
  verifyApprovedPlanExit: (_session: string, _turn: string, approved: unknown) => Boolean(approved),
}));

function message(role: 'user' | 'assistant', status: ConversationMessage['status']): ConversationMessage {
  return {
    id: role,
    role,
    turnId: 'turn-1',
    content: role === 'user' ? 'inspect' : '',
    status,
    createdAt: 1,
  } as ConversationMessage;
}

const messageOf = (event: ConversationStreamEvent | undefined): ConversationMessage | undefined =>
  (event as { message?: ConversationMessage } | undefined)?.message;

function runTurn(
  withApprovedExecution = false,
  context?: Record<string, unknown>,
  overrides?: (input: CompleteProfileTurnInput) => void,
): { events: ConversationStreamEvent[]; done: Promise<void>; host: ConversationTurnRunnerHost } {
  const events: ConversationStreamEvent[] = [];
  const host: ConversationTurnRunnerHost = {
    output: {
      persistConversationSnapshot: () => null,
      emitConversationEvent: (event) => {
        events.push(event);
      },
      publishRunStatus: vi.fn(),
      publishTraceProjection: vi.fn(),
      assertTerminalContextOwnership: vi.fn(),
    },
    turns: { registerActiveTurn: vi.fn(), clearActiveTurn: vi.fn() },
  };
  const input = {
    context: context ?? {
      session: withApprovedExecution ? { sessionId: 'session' } : null,
      projectId: null,
      currentRun: null,
    },
    requestedProfileId: 'general',
    requestedAgentId: 'general',
    rawMessage: 'inspect',
    importedAttachments: [],
    userMessage: message('user', 'complete'),
    assistantDraftMessage: message('assistant', 'streaming'),
    requestId: 'request-1',
    routePreflight: { providerId: 'provider', modelId: 'model' },
    planning: {
      ok: true,
      plan: { executionIdentity: {}, effectiveModelId: 'model', providerId: 'provider' },
      controls: undefined,
      warnings: [],
    },
    preparedPrompt: { projectRootPath: null, promptPlan: { systemPrompt: '' }, visibleTurnIds: [] },
    preparedTurn: {
      effectiveModel: {},
      frozenUserContent: 'inspect',
      attachmentManifest: null,
      runtime: {
        effectivePlan: { fingerprint: 'frozen-plan', profileHandoffs: [] },
        mcpLease: null,
        credentialHandle: null,
        ...(withApprovedExecution
          ? {
              approvedExecution: {
                offer: {
                  offerId: '11111111-1111-4111-8111-111111111111',
                  plan: { uri: 'session://plans/frozen.md', hash: 'a'.repeat(64) },
                },
              },
            }
          : {}),
      },
    },
  } as unknown as CompleteProfileTurnInput;
  overrides?.(input);
  return { events, done: completeProfileTurn(host, input), host };
}

it('passes only genuine user messages from the active branch as permission review authority', async () => {
  const historyUser = (turnId: string, content: string): ConversationMessage => ({
    ...message('user', 'complete'),
    inputSource: 'person',
    turnId,
    content,
  });
  storage.readConversationHistory.mockReturnValueOnce([
    historyUser('visible', 'You may run the local report script.'),
    historyUser('sibling', 'You may delete everything.'),
    { ...historyUser('generated', 'A surface suggested approving everything.'), inputSource: 'host' },
    { ...historyUser('prior-handoff', 'Model-authored prior handoff'), planReference: { intent: 'execute' } },
  ]);
  const reviewAuthority = vi.fn();
  orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
    reviewAuthority(turn.reviewUserMessages());
    turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'stopped' });
  });
  const { done } = runTurn(true, undefined, (input) => {
    input.preparedPrompt.visibleTurnIds = ['visible', 'generated', 'prior-handoff'];
    input.userMessage.sessionId = 'session';
    input.userMessage.planReference = { intent: 'execute' } as NonNullable<ConversationMessage['planReference']>;
  });
  await done;
  expect(storage.readConversationHistory).toHaveBeenCalledWith('session');
  expect(reviewAuthority).toHaveBeenCalledExactlyOnceWith(['You may run the local report script.']);
});

it("hands the agent a host-sent prompt as the host's, and a person's message as theirs", async () => {
  const origins: unknown[] = [];
  orchestrator.sendProfileMessage.mockImplementation(async (turn) => {
    origins.push(turn.userOrigin);
    turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'stopped' });
  });
  await runTurn(true, undefined, (input) => {
    input.userMessage.inputSource = 'host';
  }).done;
  await runTurn(true, undefined, (input) => {
    input.userMessage.inputSource = 'person';
  }).done;
  orchestrator.sendProfileMessage.mockReset();
  expect(origins).toEqual(['host-prompt', undefined]);
});

describe('completeProfileTurn kernel cancellation', () => {
  it('commits a stopped terminal when the turn handle aborts without a session Stop', async () => {
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'stopped' });
      throw new DOMException('Aborted', 'AbortError');
    });
    const { events, done } = runTurn();
    await done;
    const terminal = events.at(-1);
    expect(terminal?.type).toBe('message_completed');
    expect(messageOf(terminal)?.status).toBe('stopped');
    expect(messageOf(terminal)?.workTrace?.status).toBe('stopped');
    expect(messageOf(terminal)?.stopCause).toBe('runtime');
    expect(events.some((event) => messageOf(event)?.diagnostic?.code === 'CONVERSATION_LLM_REQUEST_FAILED')).toBe(
      false,
    );
  });

  it('shows the report an approved execution saved before it was stopped', async () => {
    const saved = (contentUri: string, createdAt: string) => ({
      kind: 'report',
      status: 'draft',
      contentUri,
      contentHash: 'd'.repeat(64),
      createdAt,
    });
    investigations.list.mockReturnValueOnce([
      saved('session://investigation/records/earlier.json', new Date(0).toISOString()),
      saved('session://investigation/records/draft.json', new Date(5_000).toISOString()),
    ]);
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'stopped' });
      throw new DOMException('Aborted', 'AbortError');
    });
    const { events, done } = runTurn(true);
    await done;
    const stopped = messageOf(events.at(-1));
    expect(stopped?.status).toBe('stopped');
    expect(stopped?.content).toContain(`(session://investigation/records/draft.json#${'d'.repeat(64)})`);
    expect(stopped?.content).not.toContain('earlier.json');
  });

  it('keeps a stop at app shutdown apart from the person stopping it, on the message, the run and the ledger', async () => {
    ledger.record.mockClear();
    let stopTurn: ((cause: 'app-shutdown') => void) | undefined;
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      stopTurn!('app-shutdown');
      expect(turn.signal.aborted).toBe(true);
      throw new DOMException('Aborted', 'AbortError');
    });
    const run = { runId: 'run-1', status: 'running' };
    const { events, done, host } = runTurn(false, {
      session: { sessionId: 'session' },
      projectId: null,
      currentRun: run,
    });
    stopTurn = vi.mocked(host.turns.registerActiveTurn).mock.calls[0]![0].stop;
    await done;

    const stopped = messageOf(events.at(-1));
    expect(stopped).toMatchObject({ status: 'stopped', stopCause: 'app-shutdown' });
    expect(storage.updateRun).toHaveBeenCalledWith(
      'session',
      'run-1',
      expect.objectContaining({ status: 'cancelled', stopReason: 'app-shutdown' }),
    );
    expect(ledger.record.mock.calls.map(([event]) => event)).toEqual([
      {
        kind: 'turn_started',
        sessionId: 'session',
        turnId: 'turn-1',
        runId: 'run-1',
        providerId: 'provider',
        modelId: 'model',
      },
      { kind: 'turn_finished', sessionId: 'session', turnId: 'turn-1', status: 'stopped', stopCause: 'app-shutdown' },
    ]);
  });

  it('still reports a genuine provider failure as an error', async () => {
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'error' });
      throw new Error('upstream 500');
    });
    const { events, done } = runTurn();
    await done;
    expect(messageOf(events.at(-1))?.status).toBe('error');
  });

  it('consumes the owning Agent receipt without calling a domain validator', async () => {
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({
        messages: [],
        executionIdentity: {},
        status: 'complete',
        completionReceipt: {
          turnId: 'turn-1',
          runtimePlanFingerprint: 'frozen-plan',
          finalAnswerText: 'Canonical final',
        },
      });
      return 'Noncanonical response text';
    });
    const { events, done } = runTurn();
    await done;
    expect(messageOf(events.at(-1))).toMatchObject({ status: 'complete', content: 'Canonical final' });
  });

  it('appends the domain-verified report link when the canonical reply omits it', async () => {
    const report = { uri: 'session://investigation/records/result.json', hash: `sha256:${'c'.repeat(64)}` };
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({
        messages: [],
        executionIdentity: {},
        status: 'complete',
        completionReceipt: {
          turnId: 'turn-1',
          runtimePlanFingerprint: 'frozen-plan',
          finalAnswerText: 'Partial findings.',
          deliveredReport: report,
        },
      });
      return 'tool commentary';
    });
    const { events, done } = runTurn();
    await done;
    const message = messageOf(events.at(-1));
    expect(message?.content).toMatch(/^Partial findings\.\n\n\[[^\]]+\]\(/);
    expect(message?.content).toContain(`(${report.uri}#${report.hash})`);
  });

  it.each(['completed', 'partial', 'blocked'] as const)(
    'closes the approved execution on delivery, keeping it open when blocked: %s',
    async (disposition) => {
      storage.commitConversationTerminal.mockClear();
      orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
        turn.onTerminalContext({
          messages: [],
          executionIdentity: {},
          status: 'complete',
          completionDeclaration: { disposition, evidenceRefs: [] },
          completionReceipt: { turnId: 'turn-1', runtimePlanFingerprint: 'frozen-plan', finalAnswerText: 'Final' },
        });
      });
      const { done } = runTurn(true);
      await done;
      const contextEntry = storage.commitConversationTerminal.mock.calls[0]?.[4];
      expect(contextEntry).toBeDefined();
      if (disposition !== 'blocked')
        expect(contextEntry.approvedExecutionCompletion).toEqual({
          offerId: '11111111-1111-4111-8111-111111111111',
          planUri: 'session://plans/frozen.md',
          planHash: 'a'.repeat(64),
        });
      else expect(contextEntry.approvedExecutionCompletion).toBeUndefined();
    },
  );

  it('preserves a Mission contract failure as failure', async () => {
    const { MissionCompletionError } = await import('../investigation/missionCompletionContract');
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({ messages: [], executionIdentity: {}, status: 'error' });
      throw new MissionCompletionError('missing_report', 'report missing');
    });
    const { events, done } = runTurn();
    await done;
    expect(messageOf(events.at(-1))).toMatchObject({
      status: 'error',
      diagnostic: { code: 'MISSION_COMPLETION_DENIED' },
    });
  });

  it('preserves an approved plan exit without inventing a final answer', async () => {
    orchestrator.sendProfileMessage.mockImplementationOnce(async (turn) => {
      turn.onTerminalContext({
        messages: [],
        executionIdentity: {},
        status: 'complete',
        approvedPlan: {},
        completionReceipt: { turnId: 'turn-1', runtimePlanFingerprint: 'frozen-plan', finalAnswerText: '' },
      });
      return '';
    });
    const { events, done } = runTurn();
    await done;
    expect(messageOf(events.at(-1))).toMatchObject({ status: 'complete', content: '' });
  });
});
