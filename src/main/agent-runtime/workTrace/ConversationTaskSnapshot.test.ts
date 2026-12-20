import { expect, it } from 'vitest';
import { upsertTaskSnapshot, withFinalTaskSnapshot } from './ConversationTaskSnapshot';
import type { ConversationTaskSnapshotItem, ConversationWorkTrace } from '@shared/types/conversation';

const item = (status: ConversationTaskSnapshotItem['status'], statusReason?: string): ConversationTaskSnapshotItem => ({
  taskId: 'task-1',
  title: 'Find the drop',
  status,
  ...(statusReason ? { statusReason } : {}),
  order: 0,
  number: 1,
});
const traceWith = (items: ConversationTaskSnapshotItem[] | null): ConversationWorkTrace => ({
  status: 'running',
  updatedAt: 1,
  blocks: items
    ? [
        {
          id: 'task-snapshot-1',
          kind: 'task_snapshot',
          title: 'Tasks updated',
          status: 'complete',
          displayOrder: 1,
          toolCalls: [],
          startedAt: 1,
          taskSnapshot: { change: 'updated', completed: 0, total: items.length, items },
        },
      ]
    : [],
});

it('adds the state the turn ended on when a Task moved after its last snapshot, leaving that snapshot as it was', () => {
  const trace = traceWith([item('blocked', 'Waiting for capture')]);
  const next = withFinalTaskSnapshot(trace, [item('completed')], 'turn-1', 2)!;
  expect(next.blocks[0]).toEqual(trace.blocks[0]);
  expect(next.blocks.find((block) => block.id === 'task-snapshot-final-turn-1')?.taskSnapshot).toMatchObject({
    change: 'final',
    completed: 1,
    total: 1,
    items: [{ status: 'completed' }],
  });
});

it('adds nothing when the tasks still match the last snapshot, or the turn recorded none', () => {
  const blocked = traceWith([item('blocked', 'Waiting for capture')]);
  expect(withFinalTaskSnapshot(blocked, [item('blocked', 'Waiting for capture')], 'turn-1', 2)).toBe(blocked);
  const untouched = traceWith(null);
  expect(withFinalTaskSnapshot(untouched, [item('completed')], 'turn-1', 2)).toBe(untouched);
});

const task = (
  taskId: string,
  status: ConversationTaskSnapshotItem['status'],
  waitingOn?: string,
): ConversationTaskSnapshotItem => ({
  taskId,
  title: taskId,
  status,
  ...(waitingOn ? { waitingOn: [{ taskId: waitingOn, title: waitingOn, reason: 'unfinished' as const }] } : {}),
  order: Number(taskId.slice(-1)),
  number: Number(taskId.slice(-1)) + 1,
});
const write = (id: string, type: 'task.created' | 'task.updated') => ({ id, type, timestamp: Number(id.slice(1)) });
const taskCall = (toolName: string, displayOrder: number) => ({
  toolCallId: `${toolName}-${displayOrder}`,
  toolName,
  status: 'complete' as const,
  displayOrder,
});

it('keeps creating Tasks and linking their dependencies in one card, and starts a new card when a Task starts', () => {
  let trace = upsertTaskSnapshot(
    undefined,
    write('e1', 'task.created'),
    [task('t1', 'pending'), task('t2', 'pending')],
    'loop-1',
  );
  trace = upsertTaskSnapshot(
    trace,
    write('e2', 'task.updated'),
    [task('t1', 'pending'), task('t2', 'pending', 't1')],
    'loop-2',
  );
  const cards = trace.blocks.filter((block) => block.kind === 'task_snapshot');
  expect(cards).toHaveLength(1);
  expect(cards[0]!.taskSnapshot).toMatchObject({
    change: 'created',
    items: [{ taskId: 't1' }, { taskId: 't2', waitingOn: [{ taskId: 't1' }] }],
  });
  trace = upsertTaskSnapshot(
    trace,
    write('e3', 'task.updated'),
    [task('t1', 'in_progress'), task('t2', 'pending', 't1')],
    'loop-3',
  );
  expect(
    trace.blocks.filter((block) => block.kind === 'task_snapshot').map((block) => block.taskSnapshot?.change),
  ).toEqual(['created', 'updated']);
});

it('starts a new card for a Task added after other work was shown', () => {
  const first = upsertTaskSnapshot(undefined, write('e1', 'task.created'), [task('t1', 'pending')], 'loop-1');
  const order = first.blocks[0]!.displayOrder!;
  const withWork: ConversationWorkTrace = {
    ...first,
    blocks: [
      ...first.blocks,
      {
        id: 'loop-2',
        kind: 'reasoning',
        title: 'loop',
        status: 'complete',
        startedAt: 2,
        toolCalls: [taskCall('task_update', order + 1), taskCall('subagent', order + 2)],
      } as unknown as ConversationWorkTrace['blocks'][number],
    ],
  };
  const next = upsertTaskSnapshot(
    withWork,
    write('e3', 'task.created'),
    [task('t1', 'pending'), task('t2', 'pending')],
    'loop-2',
  );
  expect(next.blocks.filter((block) => block.kind === 'task_snapshot')).toHaveLength(2);
});
