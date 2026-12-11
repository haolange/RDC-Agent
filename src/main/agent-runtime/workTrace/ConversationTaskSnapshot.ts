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

const TASK_LIFECYCLE_TOOL = /^task_(?:create|update|get|list|stop)$/u;

/**
 * The Tasks card a new snapshot joins. Creating Tasks and linking their dependencies is one piece of planning, so a
 * write that changes no Task's status joins the latest card while nothing else has been shown after it (only Task
 * tool calls and thinking). A status change, or other work shown since, starts a new card.
 */
function joinableTaskSnapshot(
  trace: ConversationWorkTrace | null | undefined,
  items: readonly ConversationTaskSnapshotItem[],
): ConversationWorkTrace['blocks'][number] | undefined {
  const latest = trace?.blocks
    .filter((block) => block.kind === 'task_snapshot' && block.taskSnapshot && block.taskSnapshot.change !== 'final')
    .reduce<ConversationWorkTrace['blocks'][number] | undefined>(
      (found, block) => (!found || (block.displayOrder ?? 0) >= (found.displayOrder ?? 0) ? block : found),
      undefined,
    );
  if (!trace || !latest?.taskSnapshot) return undefined;
  const after = latest.displayOrder ?? 0;
  const next = new Map(items.map((item) => [item.taskId, item.status]));
  if (latest.taskSnapshot.items.some((item) => next.get(item.taskId) !== item.status)) return undefined;
  const shownSince = trace.blocks.some(
    (block) =>
      (block.kind !== 'task_snapshot' && (block.displayOrder ?? 0) > after) ||
      block.toolCalls.some((call) => (call.displayOrder ?? 0) > after && !TASK_LIFECYCLE_TOOL.test(call.toolName)) ||
      (block.items ?? []).some((item) => item.kind === 'text' && item.displayOrder > after),
  );
  return shownSince ? undefined : latest;
}

/** Record one Task write in the Work Process: join the current planning card, or start a new card. */
export function upsertTaskSnapshot(
  trace: ConversationWorkTrace | null | undefined,
  event: { id: string; type: 'task.created' | 'task.updated'; timestamp: number },
  items: ConversationTaskSnapshotItem[],
  parentLoopId: string,
): ConversationWorkTrace {
  const joined = joinableTaskSnapshot(trace, items);
  const change = event.type === 'task.created' || joined?.taskSnapshot?.change === 'created' ? 'created' : 'updated';
  const completed = items.filter((item) => item.status === 'completed').length;
  return upsertWorkBlock(trace, joined?.id ?? `task-snapshot-${event.id}`, {
    kind: 'task_snapshot',
    parentLoopId: joined?.parentLoopId ?? parentLoopId,
    title: change === 'created' ? 'Tasks added' : 'Tasks updated',
    stage: 'task',
    status: 'complete',
    taskSnapshot: { change, completed, total: items.length, items },
    summary: `${completed} of ${items.length} completed`,
    startedAt: joined?.startedAt ?? event.timestamp,
    completedAt: event.timestamp,
  });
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
