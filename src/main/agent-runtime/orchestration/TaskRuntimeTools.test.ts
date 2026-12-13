import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryTaskStore, TaskRegistry } from '../tasks';
import { createTaskRuntimeTools } from './TaskRuntimeTools';
import { bindTaskRootBudget } from './TaskRootBudget';
import { createPolicyBudgetState, TurnHandle } from './TurnCoordinator';

const state = vi.hoisted(() => ({ store: null as unknown as MemoryTaskStore }));
vi.mock('../tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks')>()),
  createSessionTaskStore: () => state.store,
  getDelegatedTaskScope: () => null,
}));
vi.mock('./TraceProjectionRefreshService', () => ({ traceProjectionRefreshService: { schedule: vi.fn() } }));
vi.mock('../../sessions/artifacts/SessionArtifactResolver', () => ({ sessionArtifactResolver: { read: vi.fn() } }));

const policy = (toolCalls = 1, maxToolCalls = 100) => {
  const value = createPolicyBudgetState({ maxToolCalls, maxSubagents: 5, maxChildDepth: 3, maxWallTimeMs: 600_000 });
  value.toolCalls = toolCalls;
  return value;
};

beforeEach(() => {
  state.store = new MemoryTaskStore();
  vi.clearAllMocks();
});

function runtimeUpdate(budget: ReturnType<typeof policy>, turnId = 'new-turn') {
  const turn = { policyBudget: budget, subagentBudget: { depth: 0 }, turnId, generation: 1 } as unknown as TurnHandle;
  return createTaskRuntimeTools({
    sessionId: 'owner',
    turnHandle: turn,
    activeTurns: { getActiveTurn: () => turn },
  }).find((tool) => tool.name === 'task_update')!;
}

async function historicalDirect(registry: TaskRegistry, rootBudgetId: string, calls = 3, cap = 10) {
  const budget = policy(calls, cap);
  await bindTaskRootBudget(registry, 'owner', budget, rootBudgetId);
  const [task] = await registry.createTasks([{ subject: `Historical ${rootBudgetId}` }]);
  const execution = await registry.startExecution(task!.id, {
    mode: 'direct',
    rootBudgetId,
    budget: { toolCalls: calls, maxToolCalls: cap, deadlineAt: budget.wallStartedAt + budget.maxWallTimeMs },
  });
  await registry.settleExecution(execution.id, {
    expectedGeneration: execution.generation,
    status: 'blocked',
    result: { disposition: 'blocked', summary: 'Historical result retained', outputs: {} },
  });
  return task!;
}

describe('direct Task runtime root selection', () => {
  it('resumes the cancelled goal through a fresh owning turn charged to that turn root, leaving the old root as it was', async () => {
    const registry = new TaskRegistry(state.store);
    const task = await registry.createTask('Continue stopped work');
    await runtimeUpdate(policy(5), 'first-turn').execute('first', { taskId: task.id, status: 'in_progress' });
    await registry.cancelTask(task.id);
    const [old] = await registry.listExecutions(task.id);
    const oldRoot = await registry.getRootBudget(old!.rootBudgetId!);
    const live = policy(1);
    await runtimeUpdate(live, 'later-turn').execute('resume', {
      taskId: task.id,
      status: 'in_progress',
      resumeCancelled: true,
    });
    const executions = await registry.listExecutions(task.id);
    expect(executions[0]).toEqual(old);
    expect(executions[1]).toMatchObject({ generation: 2, budget: { toolCalls: 1, maxToolCalls: 100 } });
    expect(executions[1]!.rootBudgetId).not.toBe(old!.rootBudgetId);
    expect(live.toolCalls).toBe(1);
    expect(await registry.getRootBudget(old!.rootBudgetId!)).toEqual(oldRoot);
    expect(await registry.listTasks()).toHaveLength(1);
  });

  it('continues a blocked Task in a later user turn under that turn root, with its own start and deadline', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-11T08:00:00Z') });
    try {
      const registry = new TaskRegistry(state.store);
      const task = await registry.createTask('Anchor the symptom');
      const first = policy(7);
      await runtimeUpdate(first, 'first-turn').execute('start', { taskId: task.id, status: 'in_progress' });
      const [initial] = await registry.listExecutions(task.id);
      await registry.settleExecution(initial!.id, {
        expectedGeneration: initial!.generation,
        status: 'blocked',
        result: { disposition: 'blocked', summary: 'Anchor not established.', outputs: {} },
      });
      const firstRoot = await registry.getRootBudget(initial!.rootBudgetId!);

      vi.setSystemTime(Date.parse('2026-11-11T08:05:00Z'));
      const later = policy(2);
      await runtimeUpdate(later, 'continue-turn').execute('continue', { taskId: task.id, status: 'in_progress' });
      const continued = (await registry.listExecutions(task.id)).at(-1)!;
      expect(continued.generation).toBe(2);
      expect(continued.rootBudgetId).not.toBe(initial!.rootBudgetId);
      expect(continued.budget.toolCalls).toBe(2);
      expect(later.toolCalls).toBe(2);
      expect(later.wallStartedAt).toBeGreaterThan(first.wallStartedAt);
      await expect(registry.getRootBudget(continued.rootBudgetId!)).resolves.toMatchObject({
        toolCalls: 2,
        startedAt: later.wallStartedAt,
      });
      await expect(registry.getRootBudget(initial!.rootBudgetId!)).resolves.toEqual(firstRoot);

      await registry.settleExecution(continued.id, {
        expectedGeneration: continued.generation,
        status: 'blocked',
        result: { disposition: 'blocked', summary: 'Still not anchored.', outputs: {} },
      });
      vi.setSystemTime(later.wallStartedAt + later.maxWallTimeMs + 60_000);
      await expect(
        runtimeUpdate(policy(0), 'after-deadline').execute('late', { taskId: task.id, status: 'in_progress' }),
      ).resolves.toBeDefined();
      expect(await registry.listExecutions(task.id)).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('charges a cancelled delegated Task resumed as direct work to this turn root, not its delegating root', async () => {
    const registry = new TaskRegistry(state.store, { onCancelExecution: async () => undefined });
    const inherited = policy(7, 16);
    await bindTaskRootBudget(registry, 'owner', inherited, 'delegated-root');
    const task = await registry.createTask('Continue an originally delegated goal');
    await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      rootBudgetId: 'delegated-root',
      frozenPlanRef: 'turn:old-child:generation:1',
      budget: { toolCalls: 5, maxToolCalls: 12, deadlineAt: inherited.wallStartedAt + inherited.maxWallTimeMs },
    });
    await registry.cancelTask(task.id);
    const old = (await registry.listExecutions(task.id))[0]!;
    const root = await registry.getRootBudget('delegated-root');
    const live = policy(1, 100);
    await runtimeUpdate(live).execute('resume-delegated', {
      taskId: task.id,
      status: 'in_progress',
      resumeCancelled: true,
    });
    const current = (await registry.listExecutions(task.id)).at(-1)!;
    expect(current).toMatchObject({
      generation: 2,
      mode: 'direct',
      budget: { toolCalls: 1, maxToolCalls: 100 },
    });
    expect(current.rootBudgetId).not.toBe('delegated-root');
    expect(live.toolCalls).toBe(1);
    expect(live.maxToolCalls).toBe(100);
    expect(await registry.getRootBudget('delegated-root')).toEqual(root);
    expect(await registry.getExecution(old.id)).toEqual(old);
  });
  it('wires task_get to the actual active ledger after starting the owned Task', async () => {
    const registry = new TaskRegistry(state.store);
    const [task] = await registry.createTasks([{ subject: 'Budget preflight' }]);
    const live = policy(2);
    const turn = new TurnHandle({ sessionKey: 'owner', turnId: 'budget-turn', generation: 1, policyBudget: live });
    try {
      const tools = createTaskRuntimeTools({
        sessionId: 'owner',
        turnHandle: turn,
        activeTurns: { getActiveTurn: () => turn },
      });
      await tools
        .find((tool) => tool.name === 'task_update')!
        .execute('start', { taskId: task!.id, status: 'in_progress' });
      const before = await registry.getRootBudget((await registry.listExecutions(task!.id))[0]!.rootBudgetId!);
      const result = await tools.find((tool) => tool.name === 'task_get')!.execute('preflight', { taskId: task!.id });
      const first = result.content[0];
      const snapshot = JSON.parse(first?.type === 'text' ? first.text : '{}').budgetSnapshot;
      expect(snapshot).toMatchObject({
        isReservation: false,
        root: { toolCalls: 2 },
        live: { turnId: 'budget-turn', generation: 1, remainingPolicy: { toolCalls: 98 } },
      });
      expect(await registry.getRootBudget(before!.id)).toEqual(before);
    } finally {
      turn.close();
    }
  });

  it('starts a new successor under the live root established by its completed delegated dependency', async () => {
    const registry = new TaskRegistry(state.store);
    const old = await historicalDirect(registry, 'old-root');
    const oldBudget = await registry.getRootBudget('old-root');
    const live = policy(5);
    await bindTaskRootBudget(registry, 'owner', live, 'current-root');
    const [review] = await registry.createTasks([{ subject: 'New artifact review', parentTaskId: old.id }]);
    const execution = await registry.startExecution(review!.id, {
      mode: 'subagent',
      dispatch: 'wait',
      rootBudgetId: 'current-root',
      budget: { toolCalls: 0, maxToolCalls: 80, deadlineAt: live.wallStartedAt + live.maxWallTimeMs },
    });
    await registry.settleExecution(execution.id, {
      expectedGeneration: execution.generation,
      status: 'completed',
      result: { disposition: 'completed', summary: 'New review completed', outputs: {} },
    });
    const [next] = await registry.createTasks([
      { subject: 'New evidence decision', parentTaskId: old.id, blockedBy: [review!.id] },
    ]);
    await runtimeUpdate(live).execute('start-next', { taskId: next!.id, status: 'in_progress' });
    expect(await registry.listExecutions(next!.id)).toEqual([
      expect.objectContaining({ rootBudgetId: 'current-root', generation: 1 }),
    ]);
    expect(await registry.getRootBudget('old-root')).toEqual(oldBudget);
    expect((await registry.getRootBudget('current-root'))?.toolCalls).toBe(5);
    expect(await registry.listExecutions(old.id)).toHaveLength(1);
  });

  it('does not hydrate an unrelated historical root for the first direct Task in a fresh turn', async () => {
    const registry = new TaskRegistry(state.store);
    await historicalDirect(registry, 'unrelated-root');
    const before = await registry.getRootBudget('unrelated-root');
    const [task] = await registry.createTasks([{ subject: 'Independent new scope' }]);
    const live = policy(2);
    await runtimeUpdate(live).execute('start', { taskId: task!.id, status: 'in_progress' });
    const [execution] = await registry.listExecutions(task!.id);
    expect(execution?.rootBudgetId).not.toBe('unrelated-root');
    expect(execution?.budget.toolCalls).toBe(2);
    expect(execution?.budget.maxToolCalls).toBe(100);
    expect(await registry.getRootBudget('unrelated-root')).toEqual(before);
  });

  it('charges a retry to this turn root, whatever older roots exist', async () => {
    const registry = new TaskRegistry(state.store);
    const retried = await historicalDirect(registry, 'retry-root', 3, 10);
    const original = await registry.getRootBudget('retry-root');
    await historicalDirect(registry, 'other-root', 9, 20);
    const unrelated = await registry.getRootBudget('other-root');
    const live = policy(1);
    await runtimeUpdate(live).execute('retry', { taskId: retried.id, status: 'in_progress' });
    const executions = await registry.listExecutions(retried.id);
    expect(executions).toHaveLength(2);
    expect(executions.at(-1)).toMatchObject({ generation: 2, budget: { toolCalls: 1, maxToolCalls: 100 } });
    expect(executions.at(-1)!.rootBudgetId).not.toBe('retry-root');
    expect(live.toolCalls).toBe(1);
    expect(live.maxToolCalls).toBe(100);
    expect(await registry.getRootBudget('retry-root')).toEqual(original);
    expect(await registry.getRootBudget('other-root')).toEqual(unrelated);
  });

  it('charges two old Tasks from different roots, continued in one turn, to that turn root', async () => {
    const registry = new TaskRegistry(state.store);
    const first = await historicalDirect(registry, 'old-root');
    const second = await historicalDirect(registry, 'older-root');
    const firstBudget = await registry.getRootBudget('old-root');
    const secondBudget = await registry.getRootBudget('older-root');
    const live = policy(5);
    await bindTaskRootBudget(registry, 'owner', live, 'current-root');
    const update = runtimeUpdate(live);
    await update.execute('first', { taskId: first.id, status: 'in_progress' });
    await update.execute('second', { taskId: second.id, status: 'in_progress' });
    const roots = [first, second].map(async (task) => (await registry.listExecutions(task.id)).at(-1)!.rootBudgetId);
    expect(await Promise.all(roots)).toEqual(['current-root', 'current-root']);
    expect(await registry.getRootBudget('old-root')).toEqual(firstBudget);
    expect(await registry.getRootBudget('older-root')).toEqual(secondBudget);
  });
});
