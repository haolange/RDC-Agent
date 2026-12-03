import { upsertWorkBlock } from './ConversationWorkTrace';
import type { ConversationTaskSnapshotItem, ConversationWorkTrace } from '@shared/types/conversation';

export function normalizeTaskSnapshotItems(payload: {
  taskId?: string;
  title?: string;
  status?: string;
  statusReason?: string;
  snapshot?: ConversationTaskSnapshotItem[];
}): ConversationTaskSnapshotItem[] {
  if (Array.isArray(payload.snapshot) && payload.snapshot.length > 0) {
    return payload.snapshot.map((item, index) => ({
      taskId: item.taskId,
      title: item.title,
      status: item.status,
      ...(item.displayState ? { displayState: item.displayState } : {}),
      statusReason: item.statusReason,
      waitingOn: item.waitingOn?.map((wait) => ({ ...wait })),
      order: typeof item.order === 'number' ? item.order : index,
    }));
  }
  const taskId = payload.taskId?.trim() || 'runtime-tasks';
  return [
    {
      taskId,
      title: payload.title?.trim() || taskId,
      status:
        payload.status === 'in_progress' ||
        payload.status === 'blocked' ||
        payload.status === 'completed' ||
        payload.status === 'cancelled'
          ? payload.status
          : 'pending',
      statusReason: payload.statusReason,
      order: 0,
    },
  ];
}

/**
 * The work trace with one more Tasks snapshot for the state a turn ended on, or the same trace. It is added only when
 * the turn recorded a snapshot of its own and the last one no longer matches: a Task settled after the turn's event
 * stream closed (a direct settle at turn end, a joined child) would otherwise leave the Work Process behind the right
 * rail. Earlier snapshots stay as recorded, and nothing here settles a Task.
 */
export function withFinalTaskSnapshot(
  trace: ConversationWorkTrace | undefined,
  current: ConversationTaskSnapshotItem[],
  turnId: string,
  at: number,
): ConversationWorkTrace | undefined {
  if (!trace || current.length === 0) return trace;
  const last = trace.blocks
    .filter((block) => block.kind === 'task_snapshot' && block.taskSnapshot)
    .reduce<ConversationWorkTrace['blocks'][number] | undefined>(
      (latest, block) => (!latest || (block.displayOrder ?? 0) >= (latest.displayOrder ?? 0) ? block : latest),
      undefined,
    );
  if (!last?.taskSnapshot) return trace;
  const items = normalizeTaskSnapshotItems({ snapshot: current });
  if (JSON.stringify(items) === JSON.stringify(normalizeTaskSnapshotItems({ snapshot: last.taskSnapshot.items })))
    return trace;
  const completed = items.filter((item) => item.status === 'completed').length;
  return upsertWorkBlock(trace, `task-snapshot-final-${turnId}`, {
    kind: 'task_snapshot',
    title: 'Tasks when the turn ended',
    stage: 'task',
    status: 'complete',
    taskSnapshot: { change: 'final', completed, total: items.length, items },
    summary: `${completed} of ${items.length} completed`,
    startedAt: at,
    completedAt: at,
  });
}
