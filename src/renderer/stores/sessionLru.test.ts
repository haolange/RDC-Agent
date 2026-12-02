import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_SESSION_CACHE_SIZE } from './sessionLru';
import { useCaptureStore } from './captureStore';
import { useConversationStore } from './conversationStore';
import { activateSessionStores, forgetSessionStores, switchSessionStores } from './sessionLifecycle';
import { useSessionStore } from './sessionStore';
import { useWorkflowStore } from './workflowStore';
import type { ConversationMessage } from '@shared/types/conversation';
import type { PreparedTurnContextSummary, RunContextUsageSummary, RunSummary } from '@shared/types/session';

const message = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'msg-1',
  turnId: 'turn-1',
  sessionId: 'session-a',
  projectId: 'project-1',
  role: 'assistant',
  content: 'from a',
  status: 'streaming',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const preparedUsageContext = (turnId: string): PreparedTurnContextSummary => ({
  requestId: `request-${turnId}`,
  turnId,
  route: {
    providerId: 'provider-a',
    adapterId: 'openai-responses',
    selectedModelId: 'model-a',
    effectiveModelId: 'model-a',
    protocol: 'OpenAIResponses',
    catalogRevision: 'catalog-1',
    routeRevision: 'route-1',
    bindingIds: [],
  },
  wirePatch: { headers: {}, body: {} },
  controls: { reasoningLevel: 'high', maxContextMode: false, fastModel: false },
  contextMode: 'normal',
  preparedInputTokens: 20,
  uncompactedInputTokens: 20,
  promptBudgetTokens: 100,
  contextWindowTokens: 100,
  maxOutputTokens: 0,
  compactionThresholdTokens: 80,
  usagePercent: 20,
  breakdown: [],
  compactionApplied: false,
  filteredArtifactCount: 0,
  preparedAt: 10,
  continuation: {
    executionFingerprint: 'test',
    strategy: 'semantic-replay',
    replayedArtifactCount: 0,
    droppedArtifactCount: 0,
    decisionCounts: [],
  },
  cache: {
    enabled: false,
    mode: 'none',
    keyCarrier: 'none',
    breakpointCarrier: 'none',
    ttl: 'none',
    breakpoint: 'none',
    stableTokenEstimate: 0,
    stableSegmentCount: 0,
    providerReported: false,
    reason: 'test',
  },
});

const usageSnapshot = (runId: string, overrides: Partial<RunContextUsageSummary> = {}): RunContextUsageSummary => ({
  runId,
  providerId: 'provider-a',
  modelId: 'model-a',
  inputTokens: 20,
  outputTokens: 2,
  totalTokens: 22,
  promptBudgetTokens: 100,
  contextWindowTokens: 100,
  maxOutputTokens: 0,
  compactionThresholdTokens: 80,
  usagePercent: 22,
  occupiedTokens: 20,
  breakdown: [],
  snapshotAt: 20,
  ...overrides,
});

const runningRun = (sessionId: string): RunSummary => ({
  kind: 'conversation',
  runId: `run-${sessionId}`,
  projectId: 'project-1',
  sessionId,
  caseId: 'case-1',
  profileId: 'general',
  goal: 'Investigate',
  captures: [],
  startedAt: 1,
  status: 'running',
  backend: 'local',
});

describe('sessionLru & session-keyed domain stores', () => {
  beforeEach(() => {
    useConversationStore.getState().reset();
    useWorkflowStore.getState().reset();
    useCaptureStore.getState().reset();
    useSessionStore.getState().reset();
  });

  it('caches background conversation messages directly in conversationStore and hydrates on activate', () => {
    useConversationStore
      .getState()
      .upsertSessionMessages('session-a', [message({ content: 'cached stream', updatedAt: 2 })]);
    expect(useConversationStore.getState().conversationMessages).toHaveLength(0);

    activateSessionStores('session-a');
    expect(useConversationStore.getState().conversationMessages[0]?.content).toBe('cached stream');
  });

  it('snapshots the outgoing active session when switching and restores on return', () => {
    activateSessionStores('session-a');
    useConversationStore.getState().upsertConversationMessage(message({ content: 'active', status: 'complete' }));
    switchSessionStores({ previousSessionId: 'session-a', nextSessionId: 'session-b' });
    expect(useConversationStore.getState().conversationMessages).toHaveLength(0);

    activateSessionStores('session-a');
    expect(useConversationStore.getState().conversationMessages[0]?.content).toBe('active');
  });

  it('hydrates only the activated session context and opened capture', () => {
    const contextSnapshot = {
      contextId: 'context-a',
      sessionId: 'session-a',
      backend: 'local',
      runtimeOwner: 'owner-a',
      ownerLeaseId: 'lease-a',
      activeCapture: 'capture-a',
      deviceLabel: 'Local',
      captureDescriptors: [
        { id: 'capture-a', filePath: 'D:/a.rdc', role: 'primary', backendHint: 'local', status: 'open' },
      ],
    } as never;
    const openedCapture = {
      projectId: 'project-a',
      ownerSessionId: 'session-a',
      filePath: 'D:/a.rdc',
      status: 'open',
    } as never;
    useCaptureStore.getState().setSessionContextSnapshot('session-a', contextSnapshot);
    useCaptureStore.getState().setSessionOpenedCapture('session-a', openedCapture);
    expect(useCaptureStore.getState().contextSnapshot).toBeNull();

    activateSessionStores('session-a');
    expect(useCaptureStore.getState().contextSnapshot?.contextId).toBe('context-a');
    expect(useCaptureStore.getState().openedCapture?.projectId).toBe('project-a');
    expect(useCaptureStore.getState().captures.map((capture) => capture.id)).toEqual(['capture-a']);
  });

  it('forgetSessionStores removes cached session slices across stores', () => {
    useConversationStore.getState().upsertSessionMessages('session-a', [message()]);
    forgetSessionStores('session-a');
    activateSessionStores('session-a');
    expect(useConversationStore.getState().conversationMessages).toHaveLength(0);
    expect(useConversationStore.getState().bySessionId['session-a']?.allConversationMessages).toEqual([]);
  });

  it('accepts prepared turn usage when its durable run id differs from the conversation turn id', () => {
    activateSessionStores('session-a');
    const session = useSessionStore.getState();
    session.setPreparedTurnContext(preparedUsageContext('turn-a'));
    session.setConversationPreparationPhase('current');
    switchSessionStores({ previousSessionId: 'session-a', nextSessionId: 'session-b' });

    useSessionStore.getState().markSessionTurnTerminal('session-a', 'turn-a', true);
    useSessionStore.getState().setSessionRunUsage('session-a', usageSnapshot('run-a'), null);

    activateSessionStores('session-a');
    expect(useSessionStore.getState()).toMatchObject({
      conversationPreparationPhase: 'idle',
      preparedTurnContext: null,
      lastKnownUsage: expect.objectContaining({ runId: 'run-a' }),
    });
  });

  it('drops a stale background usage snapshot from before the prepared turn', () => {
    activateSessionStores('session-b');
    const active = useSessionStore.getState();
    active.setPreparedTurnContext(preparedUsageContext('turn-b'));
    active.setConversationPreparationPhase('current');
    switchSessionStores({ previousSessionId: 'session-b', nextSessionId: 'session-other' });

    useSessionStore.getState().setSessionRunUsage('session-b', usageSnapshot('run-a', { snapshotAt: 5 }), null);

    expect(useSessionStore.getState().bySessionId['session-b']?.lastKnownUsage).toBeNull();
  });

  it('caps cached idle sessions at 16 while never evicting active or streaming/running sessions', () => {
    expect(MAX_SESSION_CACHE_SIZE).toBe(16);
    useConversationStore
      .getState()
      .upsertSessionMessages('streaming-bg', [message({ sessionId: 'streaming-bg', status: 'streaming' })]);
    useSessionStore.getState().setSessionCurrentRun('running-bg', runningRun('running-bg'));

    for (let index = 0; index < 20; index += 1) {
      const id = `idle-${index}`;
      activateSessionStores(id);
      useConversationStore
        .getState()
        .upsertConversationMessage(message({ id: `m-${index}`, sessionId: id, status: 'complete' }));
      useWorkflowStore.getState().setTracePresentation(null);
      useSessionStore.getState().setCurrentRun(null);
    }

    const convKeys = Object.keys(useConversationStore.getState().bySessionId);
    const runKeys = Object.keys(useSessionStore.getState().bySessionId);
    expect(convKeys.length).toBeLessThanOrEqual(MAX_SESSION_CACHE_SIZE);
    expect(runKeys.length).toBeLessThanOrEqual(MAX_SESSION_CACHE_SIZE);
    expect(useConversationStore.getState().bySessionId['streaming-bg']).toBeDefined();
    expect(useConversationStore.getState().bySessionId['idle-19']).toBeDefined();
    expect(useConversationStore.getState().bySessionId['idle-0']).toBeUndefined();
    expect(useSessionStore.getState().bySessionId['running-bg']).toBeDefined();
    expect(useSessionStore.getState().bySessionId['idle-19']).toBeDefined();
  });
});
