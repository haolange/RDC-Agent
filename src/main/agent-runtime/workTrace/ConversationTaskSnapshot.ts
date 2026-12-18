import { isTaskLifecycleTool } from '@shared/conversation/loopItems';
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
      ...(typeof item.number === 'number' ? { number: item.number } : {}),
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

type TaskSnapshotBlock = ConversationWorkTrace['blocks'][number];

/** The latest Tasks card of the turn, final cards aside. */
function latestTaskSnapshot(trace: ConversationWorkTrace | null | undefined, includeFinal: boolean) {
  return trace?.blocks
    .filter(
      (block) =>
        block.kind === 'task_snapshot' && block.taskSnapshot && (includeFinal || block.taskSnapshot.change !== 'final'),
    )
    .reduce<TaskSnapshotBlock | undefined>(
      (found, block) => (!found || (block.displayOrder ?? 0) >= (found.displayOrder ?? 0) ? block : found),
      undefined,
    );
}

/** What a reader sees change on a Task: its state, its reason, or what it waits for. */
const taskFace = (item: ConversationTaskSnapshotItem): string =>
  JSON.stringify([item.status, item.displayState, item.statusReason, item.waitingOn?.map((wait) => wait.taskId)]);

/** The Tasks whose face differs between two snapshots, in the newer one's order; new Tasks count as changed. */
export function changedTaskIds(
  before: readonly ConversationTaskSnapshotItem[],
  after: readonly ConversationTaskSnapshotItem[],
): string[] {
  const previous = new Map(before.map((item) => [item.taskId, taskFace(item)]));
  return after.filter((item) => previous.get(item.taskId) !== taskFace(item)).map((item) => item.taskId);
}

/**
 * The Tasks card a new snapshot joins. Nothing shown between two writes means they are one moment of the plan, so a
 * write joins the latest card while no other tool has run after it (Task tool calls, thinking and commentary do not
 * count). Planning (creating Tasks, linking dependencies) stays on its card. Progress is kept apart by step: the
 * first status change after the plan starts an update card, status changes from the same model step join it, and a
 * later step's changes (a start, then a finish) start their own.
 */
function joinableTaskSnapshot(
  trace: ConversationWorkTrace | null | undefined,
  items: readonly ConversationTaskSnapshotItem[],
  parentLoopId: string,
): TaskSnapshotBlock | undefined {
  const latest = latestTaskSnapshot(trace, false);
  if (!trace || !latest?.taskSnapshot) return undefined;
  const after = latest.displayOrder ?? 0;
  const next = new Map(items.map((item) => [item.taskId, item.status]));
  const statusChanged = latest.taskSnapshot.items.some((item) => next.get(item.taskId) !== item.status);
  if (statusChanged && (latest.taskSnapshot.change === 'created' || latest.parentLoopId !== parentLoopId))
    return undefined;
  const shownSince = trace.blocks.some(
    (block) =>
      (block.kind !== 'task_snapshot' && (block.displayOrder ?? 0) > after) ||
      block.toolCalls.some((call) => (call.displayOrder ?? 0) > after && !isTaskLifecycleTool(call.toolName)),
  );
  return shownSince ? undefined : latest;
}

/** Record one Task write in the Work Process: join the current card, or start a new card. */
export function upsertTaskSnapshot(
  trace: ConversationWorkTrace | null | undefined,
  event: { id: string; type: 'task.created' | 'task.updated'; timestamp: number; payload?: { taskId?: string } },
  items: ConversationTaskSnapshotItem[],
  parentLoopId: string,
): ConversationWorkTrace {
  const joined = joinableTaskSnapshot(trace, items, parentLoopId);
  const change = event.type === 'task.created' || joined?.taskSnapshot?.change === 'created' ? 'created' : 'updated';
  const completed = items.filter((item) => item.status === 'completed').length;
  const previous = latestTaskSnapshot(trace, true)?.taskSnapshot?.items;
  const written = event.payload?.taskId;
  const changed =
    change === 'updated'
      ? [
          ...new Set([
            ...(joined?.taskSnapshot?.changedTaskIds ?? []),
            ...(previous ? changedTaskIds(previous, items) : []),
            ...(written && items.some((item) => item.taskId === written) ? [written] : []),
          ]),
        ]
      : undefined;
  return upsertWorkBlock(trace, joined?.id ?? `task-snapshot-${event.id}`, {
    kind: 'task_snapshot',
    parentLoopId: joined?.parentLoopId ?? parentLoopId,
    title: change === 'created' ? 'Tasks added' : 'Tasks updated',
    stage: 'task',
    status: 'complete',
    taskSnapshot: { change, completed, total: items.length, items, ...(changed ? { changedTaskIds: changed } : {}) },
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
  const last = latestTaskSnapshot(trace, true);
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
    taskSnapshot: {
      change: 'final',
      completed,
      total: items.length,
      items,
      changedTaskIds: changedTaskIds(last.taskSnapshot.items, items),
    },
    summary: `${completed} of ${items.length} completed`,
    startedAt: at,
    completedAt: at,
  });
}
