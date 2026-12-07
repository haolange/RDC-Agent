import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../orchestration/WorkflowProjectionPublisher', () => ({
  workflowProjectionPublisher: {
    publishRunUsage: vi.fn(),
  },
}));

const ledgers = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionContextStore: {
    appendUsageLedger: vi.fn((sessionId: string, line: unknown) =>
      ledgers.set(sessionId, [...(ledgers.get(sessionId) ?? []), line]),
    ),
    readUsageLedger: vi.fn((sessionId: string) => ledgers.get(sessionId) ?? []),
  },
  sessionRecordStore: { readSession: vi.fn(() => null) },
}));

vi.mock('../../settings/provider-catalog/EffectiveModelResolver', () => ({
  planEffectiveModelRequest: vi.fn(() => ({
    ok: true,
    plan: {
      contextBudgetTokens: 100_000,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_000,
      compactionThresholdTokens: 80_000,
    },
  })),
}));

vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    snapshot: vi.fn(() => ({
      revision: 1,
      user: {
        agentRuntime: { context: { compactionThresholdPercent: 80 } },
      },
    })),
    providerConnections: { get: () => undefined, list: () => [] },
  },
}));

import { sessionContextStore } from '../../sessions/store/sessionStores';
import { DebuggerLlmService, type ProviderCallUsage } from './DebuggerLlmService';
import { bindUsageTurn } from './usageLineage';

/** A provider call of the session's General; every test names what differs. */
const call = (fields: Partial<ProviderCallUsage> & Pick<ProviderCallUsage, 'turnId' | 'sessionId'>) => ({
  agentId: 'general',
  providerId: 'openai',
  modelId: 'gpt',
  inputTokens: 10,
  outputTokens: 1,
  precomputedBreakdown: [],
  tools: [],
  request: { turnKey: 'turn', requestId: 'llm-call-1' },
  ...fields,
});

describe('DebuggerLlmService cache aggregation', () => {
  let service: DebuggerLlmService;

  beforeEach(() => {
    vi.clearAllMocks();
    ledgers.clear();
    service = new DebuggerLlmService();
  });

  it('accumulates hit/miss and exposes last-turn vs cumulative rates', () => {
    service.recordAgentTurnUsage(
      call({
        runId: 'run_1',
        turnId: 'turn_1',
        sessionId: 'sess_1',
        providerId: 'openai',
        modelId: 'gpt',
        inputTokens: 100,
        outputTokens: 10,
        cacheHitTokens: 20,
        cacheMissTokens: 80,
      }),
    );
    service.recordAgentTurnUsage(
      call({
        runId: 'run_1',
        turnId: 'turn_1',
        sessionId: 'sess_1',
        providerId: 'openai',
        modelId: 'gpt',
        inputTokens: 100,
        outputTokens: 5,
        cacheHitTokens: 90,
        cacheMissTokens: 10,
      }),
    );

    const usage = service.getSessionContextUsage({ sessionId: 'sess_1', runId: 'run_1' }).usage;
    expect(usage).toMatchObject({
      cacheHitTokens: 110,
      cacheMissTokens: 90,
      cacheSavedTokens: 110,
      lastTurnCacheHitTokens: 90,
      lastTurnCacheMissTokens: 10,
      lastTurnCacheHitRate: 90,
      cumulativeCacheHitRate: 55,
      inputTokens: 200,
      outputTokens: 15,
    });
  });

  it('clears last-turn cache when the latest call has no cache telemetry', () => {
    service.recordAgentTurnUsage(
      call({
        runId: 'run_2',
        turnId: 'turn_2',
        sessionId: 'sess_2',
        providerId: 'openai',
        modelId: 'gpt',
        inputTokens: 50,
        outputTokens: 2,
        cacheHitTokens: 40,
        cacheMissTokens: 10,
      }),
    );
    service.recordAgentTurnUsage(
      call({
        runId: 'run_2',
        turnId: 'turn_2',
        sessionId: 'sess_2',
        providerId: 'openai',
        modelId: 'gpt',
        inputTokens: 40,
        outputTokens: 2,
      }),
    );

    const usage = service.getSessionContextUsage({ sessionId: 'sess_2', runId: 'run_2' }).usage;
    expect(usage?.cacheHitTokens).toBe(40);
    expect(usage?.cacheMissTokens).toBe(10);
    expect(usage?.cacheSavedTokens).toBe(40);
    expect(usage?.cumulativeCacheHitRate).toBe(80);
    expect(usage?.lastTurnCacheHitTokens).toBeUndefined();
    expect(usage?.lastTurnCacheMissTokens).toBeUndefined();
    expect(usage?.lastTurnCacheHitRate).toBeUndefined();
  });

  it('retains reported zero values and leaves unreported telemetry absent', () => {
    const turn = {
      turnId: 'turn_free',
      sessionId: 'sess_free',
      providerId: 'provider',
      modelId: 'model',
      inputTokens: 12,
      outputTokens: 1,
    };
    service.recordAgentTurnUsage(
      call({ ...turn, reasoningTokens: 0, cacheReadTokens: 0, cost: { input: 0, output: 0, total: 0 } }),
    );
    service.recordAgentTurnUsage(call(turn));
    const { usage } = service.getSessionContextUsage({ sessionId: turn.sessionId });
    expect(usage).toMatchObject({ cumulativeCost: 0, reasoningTokens: 0, cacheReadTokens: 0 });
    expect(usage).not.toHaveProperty('cost');
    expect(usage).not.toHaveProperty('cacheWriteTokens');
  });

  it('omits cache block fields when no call reported cache stats', () => {
    service.recordAgentTurnUsage(
      call({
        runId: 'run_3',
        turnId: 'turn_3',
        sessionId: 'sess_3',
        providerId: 'openai',
        modelId: 'gpt',
        inputTokens: 10,
        outputTokens: 1,
      }),
    );
    const usage = service.getSessionContextUsage({ sessionId: 'sess_3', runId: 'run_3' }).usage;
    expect(usage?.cacheHitTokens).toBeUndefined();
    expect(usage?.cacheMissTokens).toBeUndefined();
    expect(usage?.cacheSavedTokens).toBeUndefined();
    expect(usage?.cumulativeCacheHitRate).toBeUndefined();
  });
  it('uses the top-level turn as the ordinary conversation key and retains the latest route', () => {
    service.recordAgentTurnUsage(
      call({
        turnId: 'turn_ordinary',
        sessionId: 'sess_ordinary',
        providerId: 'provider-a',
        modelId: 'model-a',
        inputTokens: 12,
        outputTokens: 1,
      }),
    );
    service.recordAgentTurnUsage(
      call({
        turnId: 'turn_ordinary',
        sessionId: 'sess_ordinary',
        providerId: 'provider-b',
        modelId: 'model-b',
        inputTokens: 8,
        outputTokens: 2,
      }),
    );

    const result = service.getSessionContextUsage({ sessionId: 'sess_ordinary' });
    expect(result.stale).toBe(false);
    expect(result.usage).toMatchObject({
      runId: 'turn_ordinary',
      providerId: 'provider-b',
      modelId: 'model-b',
      inputTokens: 20,
      outputTokens: 3,
    });
    expect(service.getSessionContextUsage({ sessionId: 'sess_other', runId: 'turn_ordinary' })).toEqual({
      usage: null,
      stale: false,
    });
  });

  it('folds a run back from the ledger after a restart, the same as it was counted live, and marks it stale', () => {
    service.recordAgentTurnUsage(call({ runId: 'run_p', turnId: 't', sessionId: 'sess_p', cacheHitTokens: 4 }));
    service.recordAgentTurnUsage(call({ runId: 'run_p', turnId: 't', sessionId: 'sess_p', cacheMissTokens: 6 }));
    const live = service.getSessionContextUsage({ sessionId: 'sess_p' });
    const restarted = new DebuggerLlmService().getSessionContextUsage({ sessionId: 'sess_p' });
    expect(live.stale).toBe(false);
    expect(restarted).toEqual({ usage: { ...live.usage, snapshotAt: expect.any(Number) }, stale: true });
    expect(new DebuggerLlmService().getSessionContextUsage({ sessionId: 'sess_p', runId: 'run_other' })).toEqual({
      usage: null,
      stale: false,
    });
  });

  it('appends no line for telemetry-free zero usage', () => {
    service.recordAgentTurnUsage(
      call({ turnId: 'turn_zero', sessionId: 'sess_zero', inputTokens: 0, outputTokens: 0 }),
    );

    expect(service.getSessionContextUsage({ sessionId: 'sess_zero' })).toEqual({ usage: null, stale: false });
    expect(sessionContextStore.appendUsageLedger).not.toHaveBeenCalled();
  });

  it("puts a child's calls in the root session's ledger under the turn it works for, and leaves the run's totals alone", () => {
    const child = 'sess_c::subagent::a';
    const nested = `${child}::subagent::b`;
    const unbindChild = bindUsageTurn(child, {
      parentSessionId: 'sess_c',
      parentTurn: { runId: 'run_c', turnId: 'turn_c' },
    });
    const unbindNested = bindUsageTurn(nested, { parentSessionId: child });
    const background = `${child}::subagent::bg`;
    const unbindBackground = bindUsageTurn(background, { parentSessionId: child, detached: true });
    service.recordAgentTurnUsage(call({ runId: 'run_c', turnId: 'turn_c', sessionId: 'sess_c', tools: ['subagent'] }));
    service.recordAgentTurnUsage(call({ turnId: 'child_turn', sessionId: child, agentId: 'analyzer' }));
    service.recordAgentTurnUsage(call({ turnId: 'nested_turn', sessionId: nested, agentId: 'reviewer' }));
    service.recordAgentTurnUsage(call({ turnId: 'bg_turn', sessionId: background }));
    [unbindBackground, unbindNested, unbindChild].forEach((unbind) => unbind());

    expect(ledgers.get('sess_c')).toMatchObject([
      { scope: 'turn', runId: 'run_c', turnId: 'turn_c', scopeId: 'sess_c', promptBudgetTokens: 100_000 },
      { scope: 'subagent', runId: 'run_c', turnId: 'turn_c', scopeId: child, agentId: 'analyzer' },
      { scope: 'subagent', runId: 'run_c', turnId: 'turn_c', scopeId: nested, agentId: 'reviewer' },
      { scope: 'subagent', runId: null, turnId: null, scopeId: background },
    ]);
    expect(service.getSessionContextUsage({ sessionId: 'sess_c' }).usage).toMatchObject({ inputTokens: 10 });
  });

  it('appends a compaction call to the ledger without counting it toward the run or its latest context', () => {
    service.recordAgentTurnUsage(call({ runId: 'run_k', turnId: 'turn_k', sessionId: 'sess_k', inputTokens: 900 }));
    service.recordCompactionUsage({
      runId: 'run_k',
      turnId: 'turn_k',
      sessionId: 'sess_k',
      agentId: 'general',
      providerId: 'openai',
      modelId: 'gpt',
      inputTokens: 700,
      outputTokens: 40,
      tokensBefore: 900,
      tokensAfter: 200,
    });

    expect(ledgers.get('sess_k')?.at(-1)).toMatchObject({ scope: 'compaction', tokensBefore: 900, tokensAfter: 200 });
    expect(service.getSessionContextUsage({ sessionId: 'sess_k' }).usage).toMatchObject({
      inputTokens: 900,
      occupiedTokens: 900,
    });
  });

  it('reports every call of a turn under it, turns in the order they started and background calls apart', () => {
    service.recordAgentTurnUsage(call({ runId: 'run_1', turnId: 'a', sessionId: 'sess_r', inputTokens: 50_000 }));
    const unbind = bindUsageTurn('sess_r::subagent::x', {
      parentSessionId: 'sess_r',
      parentTurn: { runId: 'run_1', turnId: 'a' },
    });
    service.recordAgentTurnUsage(call({ turnId: 'x', sessionId: 'sess_r::subagent::x', agentId: 'analyzer' }));
    unbind();
    service.recordAgentTurnUsage(
      call({ runId: 'run_2', turnId: 'b', sessionId: 'sess_r', cost: { input: 1, output: 1, total: 2 } }),
    );
    service.recordAgentTurnUsage(call({ turnId: 'y', sessionId: 'sess_r::subagent::y', agentId: 'analyzer' }));

    const report = service.getUsageReport('sess_r');
    expect(report.turns.map((turn) => [turn.runKey, turn.calls.map((entry) => entry.scope)])).toEqual([
      ['run_1', ['turn', 'subagent']],
      ['run_2', ['turn']],
    ]);
    expect(report.turns[0]).toMatchObject({ peakOccupancy: 0.5, inputTokens: 50_010 });
    // A call leads back to the request it sent, in the scope that sent it.
    expect(report.turns[0]!.calls[1]!.request).toEqual({
      scopeId: 'sess_r::subagent::x',
      turnKey: 'turn',
      requestId: 'llm-call-1',
    });
    expect(report.background).toHaveLength(1);
    expect(report.agents.map((row) => [row.agentId, row.calls])).toEqual([
      ['general', 2],
      ['analyzer', 2],
    ]);
    expect(report.totals).toMatchObject({ calls: 4, compactions: 0, cost: 2 });
  });

  it('writes prompt budget, window, max output, and compaction threshold from the request plan', () => {
    service.recordAgentTurnUsage(
      call({
        runId: 'run_budget',
        turnId: 'turn_budget',
        sessionId: 'sess_budget',
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
        inputTokens: 12,
        outputTokens: 3,
      }),
    );

    expect(service.getSessionContextUsage({ sessionId: 'sess_budget', runId: 'run_budget' }).usage).toMatchObject({
      promptBudgetTokens: 100_000,
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_000,
      compactionThresholdTokens: 80_000,
      occupiedTokens: 12,
      usagePercent: 0,
    });
  });
});
