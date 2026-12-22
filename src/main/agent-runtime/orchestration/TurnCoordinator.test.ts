import { describe, it, expect, beforeEach } from 'vitest';
import {
  TurnCoordinator,
  TurnHandle,
  createSubagentBudgetState,
  assertSubagentBudgetAllowsChild,
  startSubagentBudgetChild,
  finishSubagentBudgetChild,
  subagentActiveWallMs,
  DEFAULT_SUBAGENT_BUDGET,
  createPolicyBudgetState,
  assertPolicyWallTimeAllowed,
  reserveDispatchBudget,
} from './TurnCoordinator';
import type { AgentEvent } from '@shared/types/agentRuntime';

function makeEvent(id: string): AgentEvent {
  return {
    id,
    type: 'assistant.delta',
    timestamp: Date.now(),
    sessionId: 's1',
    agentId: 'ask',
    payload: { text: id, providerOutputRef: { protocol: 'test', providerBlockKey: 'text:0', contentIndex: 0 } },
  };
}

describe('TurnCoordinator', () => {
  let coordinator: TurnCoordinator;

  beforeEach(() => {
    coordinator = new TurnCoordinator();
  });

  it('isolates per-session active turns', async () => {
    const a = await coordinator.beginTurn({
      sessionKey: 'session-a',
      turnId: 't1',
      eventSink: { sessionId: 'session-a' },
    });
    const b = await coordinator.beginTurn({
      sessionKey: 'session-b',
      turnId: 't2',
      eventSink: { sessionId: 'session-b' },
    });
    expect(coordinator.getActive('session-a')).toBe(a);
    expect(coordinator.getActive('session-b')).toBe(b);
    expect(a.generation).not.toBe(b.generation);
  });

  it('generation token drops late events after abort', async () => {
    const received: string[] = [];
    const handle = await coordinator.beginTurn({
      sessionKey: 's',
      turnId: 't',
      eventSink: {
        onEvent: (e) => received.push(e.id),
        sessionId: 's',
      },
    });
    const gen = handle.generation;
    expect(handle.emitEvent(makeEvent('early'), gen)).toBe(true);
    await handle.abortAndJoin({ reason: 'user_stop' });
    expect(handle.emitEvent(makeEvent('late'), gen)).toBe(false);
    expect(received).toEqual(['early']);
  });

  it('detaches the parent abort listener once the turn closes', async () => {
    const parent = new AbortController();
    const handle = new TurnHandle({ sessionKey: 's', turnId: 't', generation: 1, parentSignal: parent.signal });
    handle.close();
    parent.abort();
    await Promise.resolve();
    expect(handle.isAborted).toBe(false);
    expect(handle.reason).toBeNull();
  });

  it('propagates parent abort while the turn is open', async () => {
    const parent = new AbortController();
    const handle = new TurnHandle({ sessionKey: 's', turnId: 't', generation: 1, parentSignal: parent.signal });
    parent.abort();
    await handle.whenSettled();
    expect(handle.isAborted).toBe(true);
    expect(handle.reason).toBe('parent_abort');
  });

  it('abortAndJoin waits for registered producers', async () => {
    const handle = await coordinator.beginTurn({ sessionKey: 's', turnId: 't' });
    let joined = false;
    handle.registerProducer({
      id: 'p1',
      abort: () => undefined,
      join: async () => {
        await new Promise((r) => setTimeout(r, 50));
        joined = true;
      },
    });
    await handle.abortAndJoin({ reason: 'user_stop', graceMs: 500, forceAfterMs: 1_000 });
    expect(joined).toBe(true);
    expect(handle.isAborted).toBe(true);
    expect(handle.reason).toBe('user_stop');
  });

  it('marks an unjoined producer orphaned without dropping its ownership', async () => {
    const handle = await coordinator.beginTurn({ sessionKey: 'orphan', turnId: 't' });
    let resolveJoin!: () => void;
    const joinPromise = new Promise<void>((resolve) => {
      resolveJoin = resolve;
    });
    handle.registerProducer({
      id: 'slow',
      abort: () => undefined,
      join: () => joinPromise,
    });

    await handle.abortAndJoin({ reason: 'user_stop', graceMs: 5, forceAfterMs: 5 });
    expect(handle.isOrphaned).toBe(true);
    expect(handle.isLive(handle.generation)).toBe(false);

    resolveJoin();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('joins late-registered producers during abort', async () => {
    const handle = await coordinator.beginTurn({ sessionKey: 'late', turnId: 't' });
    let lateJoined = false;
    handle.registerProducer({
      id: 'early',
      abort: () => {
        handle.registerProducer({
          id: 'late',
          abort: () => undefined,
          join: async () => {
            await new Promise((r) => setTimeout(r, 20));
            lateJoined = true;
          },
        });
      },
      join: async () => {
        await new Promise((r) => setTimeout(r, 10));
      },
    });
    await handle.abortAndJoin({ reason: 'user_stop', graceMs: 500, forceAfterMs: 1_000 });
    expect(lateJoined).toBe(true);
    expect(handle.isOrphaned).toBe(false);
  });

  it('blocks beginTurn while an orphaned turn is unsettled', async () => {
    const first = await coordinator.beginTurn({ sessionKey: 'block-orphan', turnId: 't1' });
    let resolveJoin!: () => void;
    const joinPromise = new Promise<void>((resolve) => {
      resolveJoin = resolve;
    });
    first.registerProducer({
      id: 'slow',
      abort: () => undefined,
      join: () => joinPromise,
    });
    await first.abortAndJoin({ reason: 'user_stop', graceMs: 5, forceAfterMs: 5 });
    expect(first.isOrphaned).toBe(true);
    coordinator.endTurn(first);
    await expect(coordinator.beginTurn({ sessionKey: 'block-orphan', turnId: 't2' })).rejects.toThrow(/TURN_ORPHANED/);
    resolveJoin();
    await first.whenSettled();
    await new Promise((r) => setTimeout(r, 10));
    const second = await coordinator.beginTurn({ sessionKey: 'block-orphan', turnId: 't2' });
    expect(second.turnId).toBe('t2');
    await second.abortAndJoin({ reason: 'user_stop' });
  });

  it('counts a turn live while it is active or orphaned with producers still running', async () => {
    expect(coordinator.hasLiveTurns()).toBe(false);
    const handle = await coordinator.beginTurn({ sessionKey: 'live', turnId: 't' });
    expect(coordinator.hasLiveTurns()).toBe(true);
    let resolveJoin!: () => void;
    const joinPromise = new Promise<void>((resolve) => {
      resolveJoin = resolve;
    });
    handle.registerProducer({ id: 'slow', abort: () => undefined, join: () => joinPromise });
    await handle.abortAndJoin({ reason: 'user_stop', graceMs: 5, forceAfterMs: 5 });
    coordinator.endTurn(handle);
    expect(coordinator.getActive('live')).toBeNull();
    expect(coordinator.hasLiveTurns()).toBe(true);
    resolveJoin();
    await handle.whenSettled();
    expect(coordinator.hasLiveTurns()).toBe(false);
  });

  it('replacing session turn aborts previous', async () => {
    const first = await coordinator.beginTurn({ sessionKey: 's', turnId: 't1' });
    const second = await coordinator.beginTurn({ sessionKey: 's', turnId: 't2' });
    expect(first.isAborted).toBe(true);
    expect(coordinator.getActive('s')).toBe(second);
  });

  it('serializes concurrent begins so exactly one turn stays active and every earlier one is aborted', async () => {
    const [first, second, third] = await Promise.all(
      ['t1', 't2', 't3'].map((turnId) => coordinator.beginTurn({ sessionKey: 's', turnId })),
    );
    expect([first.isAborted, second.isAborted, third.isAborted]).toEqual([true, true, false]);
    expect(coordinator.getActive('s')).toBe(third);
  });

  it('a stop that finishes after a new turn began does not remove the new turn', async () => {
    const first = await coordinator.beginTurn({ sessionKey: 's', turnId: 't1' });
    let release!: () => void;
    const producerDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.registerProducer({ id: 'p1', abort: () => undefined, join: () => producerDone });
    const replacement = coordinator.beginTurn({ sessionKey: 's', turnId: 't2' });
    await new Promise((resolve) => setImmediate(resolve)); // the replacement is now waiting for t1 to stop
    const stopping = coordinator.abortSession('s');
    release();
    await stopping;
    expect(coordinator.getActive('s')).toBe(await replacement);
  });

  it('abortAll clears every session', async () => {
    await coordinator.beginTurn({ sessionKey: 'a', turnId: '1' });
    await coordinator.beginTurn({ sessionKey: 'b', turnId: '2' });
    await coordinator.abortAll('app_shutdown');
    expect(coordinator.getActive('a')).toBeNull();
    expect(coordinator.getActive('b')).toBeNull();
  });
});

describe('SubagentBudget', () => {
  it('preserves the existing default delegation depth without a small child count limit', () => {
    expect(DEFAULT_SUBAGENT_BUDGET.maxDepth).toBe(3);
    expect(DEFAULT_SUBAGENT_BUDGET.maxChildren).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('enforces maxDepth / maxChildren', () => {
    const state = createSubagentBudgetState({ ...DEFAULT_SUBAGENT_BUDGET, maxDepth: 2, maxChildren: 1 });
    assertSubagentBudgetAllowsChild(state);
    state.childrenSpawned += 1;
    expect(() => assertSubagentBudgetAllowsChild(state)).toThrow(/maxChildren/);

    const deep = createSubagentBudgetState(DEFAULT_SUBAGENT_BUDGET, 3);
    expect(() => assertSubagentBudgetAllowsChild(deep)).toThrow(/maxDepth/);
  });

  it('charges child-active wall without charging parent work before or between delegations', () => {
    const state = createSubagentBudgetState({ ...DEFAULT_SUBAGENT_BUDGET, maxAggregateWallMs: 300_000 });
    expect(() => assertSubagentBudgetAllowsChild(state, 1_000)).not.toThrow();
    startSubagentBudgetChild(state, 1_000);
    finishSubagentBudgetChild(state, 130_000);
    expect(subagentActiveWallMs(state, 2_000_000)).toBe(129_000);
    expect(() => assertSubagentBudgetAllowsChild(state, 2_000_000)).not.toThrow();
    startSubagentBudgetChild(state, 2_000_000);
    finishSubagentBudgetChild(state, 2_171_000);
    expect(subagentActiveWallMs(state, 3_000_000)).toBe(300_000);
    expect(() => assertSubagentBudgetAllowsChild(state, 3_000_000)).toThrow(/maxAggregateWallMs/);
  });

  it('counts overlapping children once while at least one child remains active', () => {
    const state = createSubagentBudgetState({ ...DEFAULT_SUBAGENT_BUDGET, maxAggregateWallMs: 1_500 });
    startSubagentBudgetChild(state, 1_000);
    startSubagentBudgetChild(state, 1_500);
    finishSubagentBudgetChild(state, 2_000);
    expect(subagentActiveWallMs(state, 2_250)).toBe(1_250);
    finishSubagentBudgetChild(state, 2_500);
    expect(subagentActiveWallMs(state, 9_000)).toBe(1_500);
    expect(() => assertSubagentBudgetAllowsChild(state, 9_000)).toThrow(/maxAggregateWallMs/);
  });

  it('TurnHandle carries child budget depth', () => {
    const parent = new TurnHandle({
      sessionKey: 's',
      turnId: 't',
      generation: 1,
      subagentBudget: createSubagentBudgetState(DEFAULT_SUBAGENT_BUDGET, 1),
    });
    expect(parent.subagentBudget.depth).toBe(1);
  });

  it('rejects a zero policy wall time before creating a timer', () => {
    expect(() =>
      createPolicyBudgetState({
        maxToolCalls: 1,
        maxSubagents: 1,
        maxChildDepth: 1,
        maxWallTimeMs: 0,
      }),
    ).toThrow(/POLICY_MAX_WALL_TIME_ZERO/);
    expect(() => assertPolicyWallTimeAllowed(0)).toThrow(/POLICY_MAX_WALL_TIME_ZERO/);
    expect(
      () =>
        new TurnHandle({
          sessionKey: 's',
          turnId: 't',
          generation: 1,
          policyBudget: {
            toolCalls: 0,
            subagents: 0,
            childDepth: 0,
            wallStartedAt: Date.now(),
            maxToolCalls: 1,
            maxSubagents: 1,
            maxChildDepth: 1,
            maxWallTimeMs: 0,
          },
        }),
    ).toThrow(/POLICY_MAX_WALL_TIME_ZERO/);
  });

  it('reserveDispatchBudget deducts atomically and fails the whole group without partial increment', () => {
    const budget = createPolicyBudgetState({
      maxToolCalls: 2,
      maxSubagents: 1,
      maxChildDepth: 1,
      maxWallTimeMs: 60_000,
    });
    expect(reserveDispatchBudget(budget, { toolCalls: 2, subagents: 1 })).toEqual({ ok: true });
    expect(budget.toolCalls).toBe(2);
    expect(budget.subagents).toBe(1);
    expect(budget.reservedSubagentSlots).toBe(1);
    expect(reserveDispatchBudget(budget, { toolCalls: 1, subagents: 0 })).toMatchObject({
      ok: false,
      limit: 'maxToolCalls',
    });
    expect(budget.toolCalls).toBe(2);
    expect(reserveDispatchBudget(budget, { toolCalls: 0, subagents: 1 })).toMatchObject({
      ok: false,
      limit: 'maxSubagents',
    });
    expect(budget.subagents).toBe(1);
  });
});
