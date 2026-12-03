import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FileTaskStore, TaskRegistry } from '../tasks';
import { routeTaskChanges } from './TaskChangeRouting';
import type { AgentEvent } from '@shared/types/agentRuntime';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { TurnHandle } from './TurnCoordinator';

const scheduled = vi.hoisted(() => [] as string[]);
vi.mock('./TraceProjectionRefreshService', () => ({
  traceProjectionRefreshService: { schedule: (sessionId: string) => scheduled.push(sessionId) },
}));

let root: string;
let stop: () => void;
const turns = new Map<string, { events: AgentEvent[]; live: boolean }>();
const activeTurns: ActiveTurnLookup = {
  getActiveTurn: (scope) => {
    const turn = scope ? turns.get(scope) : undefined;
    if (!turn) return null;
    return {
      generation: 1,
      eventSink: { sessionId: scope, agentId: 'general', onEvent: () => undefined },
      isLive: () => turn.live,
      emitEvent: (event: AgentEvent) => turn.events.push(event),
    } as unknown as TurnHandle;
  },
};
const registry = (origin?: string) =>
  new TaskRegistry(new FileTaskStore(root, { changeScope: 'session' }), origin ? { changeOrigin: origin } : {});

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-routing-'));
  scheduled.length = 0;
  turns.clear();
  stop = routeTaskChanges(activeTurns);
});
afterEach(async () => {
  stop();
  await rm(root, { recursive: true, force: true });
});

it('records a Task settled outside any Task tool call in the live turn and refreshes the right rail', async () => {
  const parent = { events: [] as AgentEvent[], live: true };
  turns.set('session', parent);
  const writer = registry();
  const [task] = await writer.createTasks([{ subject: 'Find the drop', executionRequired: false }]);
  // A child's settlement constructs its own registry and calls no Task tool.
  await registry().updateTask(task!.id, { status: 'completed' });
  expect(parent.events.map((event) => event.type)).toEqual(['task.created', 'task.updated']);
  expect(parent.events.at(-1)?.payload).toMatchObject({
    status: 'completed',
    snapshot: [{ taskId: task!.id, status: 'completed' }],
  });
  expect(scheduled).toEqual(['session', 'session']);
});

it("puts a delegated child's own write in the child's turn, not its parent's", async () => {
  const parent = { events: [] as AgentEvent[], live: true };
  const child = { events: [] as AgentEvent[], live: true };
  turns.set('session', parent);
  turns.set('session::child', child);
  await registry('session::child').createTask('Child step');
  expect(child.events.map((event) => event.type)).toEqual(['task.created']);
  expect(parent.events).toEqual([]);
  expect(scheduled).toEqual(['session']);
});

it('reaches only the right rail when no live turn is behind the write', async () => {
  turns.set('session', { events: [], live: false });
  await registry().createTask('Background step');
  expect(turns.get('session')!.events).toEqual([]);
  expect(scheduled).toEqual(['session']);
});
