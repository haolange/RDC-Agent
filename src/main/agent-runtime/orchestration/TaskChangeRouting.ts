import { isTransientScopeId } from '@shared/utils/executionScope';
import { generateEventId, nowMs } from '@shared/utils/id';
import { addTaskChangeListener, type TaskChange } from '../tasks/taskChangeListeners';
import { traceProjectionRefreshService } from './TraceProjectionRefreshService';
import type { ActiveTurnLookup } from './orchestratorTypes';

/**
 * Where a Task write shows up. The live turn of the writing scope records a Tasks snapshot in its Work Process (or in
 * a child's card, when a delegated child wrote), whichever registry made the write: a child's settlement or a direct
 * settle is as visible as a Task tool call. A durable session's right rail refreshes on every write. A write with no
 * live turn behind it (a background child after its parent's turn ended) reaches the right rail only.
 */
export function routeTaskChanges(activeTurns: ActiveTurnLookup): () => void {
  return addTaskChangeListener(async (change: TaskChange) => {
    if (!isTransientScopeId(change.scope)) traceProjectionRefreshService.schedule(change.scope);
    const turn = activeTurns.getActiveTurn(change.origin);
    const sink = turn?.eventSink;
    if (!turn || !sink?.onEvent || !turn.isLive(turn.generation)) return;
    const snapshot = await change.snapshot();
    turn.emitEvent(
      {
        id: generateEventId('agent-event'),
        type: change.type === 'created' ? 'task.created' : 'task.updated',
        timestamp: nowMs(),
        sessionId: sink.sessionId ?? null,
        agentId: sink.agentId,
        payload: {
          taskId: change.task.id,
          title: change.task.subject,
          status: change.task.status,
          statusReason: change.task.statusReason,
          snapshot,
        },
      },
      turn.generation,
    );
  });
}
