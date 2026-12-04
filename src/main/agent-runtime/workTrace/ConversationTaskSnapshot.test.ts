import { expect, it } from 'vitest';
import { withFinalTaskSnapshot } from './ConversationTaskSnapshot';
import type { ConversationTaskSnapshotItem, ConversationWorkTrace } from '@shared/types/conversation';

const item = (status: ConversationTaskSnapshotItem['status'], statusReason?: string): ConversationTaskSnapshotItem => ({
  taskId: 'task-1',
  title: 'Find the drop',
  status,
  ...(statusReason ? { statusReason } : {}),
  order: 0,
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
