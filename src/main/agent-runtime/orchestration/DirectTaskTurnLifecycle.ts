import { TASK_STATUS_REASONS } from '@shared/constants/taskStatusReasons';
import { AppError } from '@shared/errors/appError';
import { TaskRegistry, taskStoreForExecutionScope, getDelegatedTaskScope, type TaskExecutionRecord } from '../tasks';
import { processSupervisor } from '../../runtime/ProcessSupervisor';
import { isUserRequestedPartialDelivery } from './userOverridePolicy';
import type { TurnCompletionDeclaration, TurnHandle } from './TurnCoordinator';

const TERMINAL = new Set(['completed', 'partial', 'blocked', 'failed', 'cancelled', 'interrupted']);

/** Active delegated executions belonging to this owner or this child's descendants. */
export function activeDelegations(
  executions: readonly TaskExecutionRecord[],
  parentExecutionId?: string,
): TaskExecutionRecord[] {
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const belongsToParent = (execution: TaskExecutionRecord): boolean => {
    if (!parentExecutionId) return true;
    const visited = new Set<string>();
    let parent = execution.parentExecutionId;
    while (parent && !visited.has(parent)) {
      if (parent === parentExecutionId) return true;
      visited.add(parent);
      parent = byId.get(parent)?.parentExecutionId;
    }
    return false;
  };
  return executions.filter(
    (execution) =>
      execution.mode === 'subagent' &&
      !TERMINAL.has(execution.status) &&
      execution.id !== parentExecutionId &&
      belongsToParent(execution),
  );
}

export async function listActiveDelegations(sessionId: string): Promise<TaskExecutionRecord[]> {
  const scope = getDelegatedTaskScope(sessionId);
  if (scope && !scope.executionId)
    throw new AppError('TASK_SCOPE_UNVERIFIED', 'delegated execution identity is missing.');
  const registry = new TaskRegistry(taskStoreForExecutionScope(sessionId, scope?.ownerSessionId));
  return activeDelegations(await registry.listExecutions(), scope?.executionId);
}

export async function listUnfinishedDirectTasks(input: {
  sessionId?: string | null;
  turnId: string;
  generation: number;
}): Promise<Array<{ executionId: string; taskId: string }>> {
  if (!input.sessionId) return [];
  const delegatedScope = getDelegatedTaskScope(input.sessionId);
  const registry = new TaskRegistry(taskStoreForExecutionScope(input.sessionId, delegatedScope?.ownerSessionId));
  const frozenPlanRef = `turn:${input.turnId}:generation:${input.generation}`;
  return (await registry.listExecutions())
    .filter(
      (execution) =>
        execution.mode === 'direct' && execution.frozenPlanRef === frozenPlanRef && !TERMINAL.has(execution.status),
    )
    .map((execution) => ({ executionId: execution.id, taskId: execution.taskId }));
}

/** The declared outcome a turn's still-open direct Task executions are settled with. */
interface DeclaredSettlement {
  disposition: 'partial' | 'blocked';
  summary: string;
}

export async function settleUnfinishedDirectTasks(input: {
  sessionId?: string | null;
  turnId: string;
  generation: number;
  stopped: boolean;
  declared?: DeclaredSettlement;
}): Promise<number> {
  if (!input.sessionId) return 0;
  const delegatedScope = getDelegatedTaskScope(input.sessionId);
  const registry = new TaskRegistry(taskStoreForExecutionScope(input.sessionId, delegatedScope?.ownerSessionId));
  const unfinished = await listUnfinishedDirectTasks(input);
  for (const execution of unfinished) {
    const current = await registry.getExecution(execution.executionId);
    if (!current || TERMINAL.has(current.status)) continue;
    const declared = input.declared;
    await registry.settleExecution(current.id, {
      expectedGeneration: current.generation,
      status: input.stopped ? 'cancelled' : (declared?.disposition ?? 'blocked'),
      result: input.stopped
        ? { disposition: 'cancelled', summary: TASK_STATUS_REASONS.parentTurnStopped, outputs: {} }
        : {
            disposition: declared?.disposition ?? 'blocked',
            summary: declared?.summary ?? 'Parent turn ended without settling this direct Task execution.',
            outputs: {},
          },
    });
  }
  return unfinished.length;
}

/** A partial or blocked declaration carries the outcome the turn's open Tasks end with. */
export function declaredTaskSettlement(declaration: TurnCompletionDeclaration | null): DeclaredSettlement | undefined {
  if (declaration?.disposition !== 'partial' && declaration?.disposition !== 'blocked') return undefined;
  const summary =
    declaration.result?.summary.trim() ||
    (isUserRequestedPartialDelivery(declaration)
      ? 'The user requested delivery of the work as it stands.'
      : `The turn declared ${declaration.disposition}.`);
  return { disposition: declaration.disposition, summary };
}

/**
 * Settle the work still open when the turn ends. A partial or blocked declaration settles it with the declared
 * disposition and summary; any other ending with open work is refused.
 */
export async function requireDirectTaskSettlement(
  owner: Parameters<typeof listUnfinishedDirectTasks>[0],
  declaration: TurnCompletionDeclaration | null,
): Promise<void> {
  const declared = declaredTaskSettlement(declaration);
  const unsettled = await settleUnfinishedDirectTasks({ ...owner, stopped: false, declared });
  if (unsettled && !declared) {
    throw new AppError(
      'TASK_COMPLETION_DENIED',
      'Direct Task executions must be settled before the parent turn completes.',
    );
  }
}

/** A stopped turn cannot leave its unstarted logical Tasks actionable in a rewrite. */
export async function cancelPendingCreatedTasks(registry: TaskRegistry, turnRef: string): Promise<number> {
  const tasks = await registry.listTasks();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const belongsTo = (taskId: string, ancestorId: string): boolean => {
    let parentId = byId.get(taskId)?.parentTaskId;
    while (parentId) {
      if (parentId === ancestorId) return true;
      parentId = byId.get(parentId)?.parentTaskId;
    }
    return false;
  };
  let cancelled = 0;
  for (const task of tasks.slice().reverse()) {
    if (task.creationTurnRef !== turnRef || task.status !== 'pending') continue;
    // cancelTask cascades. Leave a parent alone if another turn owns unfinished descendants.
    if (
      tasks.some(
        (child) =>
          child.creationTurnRef !== turnRef &&
          child.status !== 'completed' &&
          child.status !== 'cancelled' &&
          belongsTo(child.id, task.id),
      )
    )
      continue;
    const current = await registry.getTask(task.id);
    if (current?.status !== 'pending') continue;
    await registry.cancelTask(task.id, TASK_STATUS_REASONS.createdTurnStopped);
    cancelled += 1;
  }
  return cancelled;
}

export async function settleJoinedTurnTaskExecutions(input: {
  sessionId?: string | null;
  turnId: string;
  generation: number;
  stopped: boolean;
  orphaned: boolean;
}): Promise<void> {
  if (input.orphaned) return;
  if (!input.sessionId) return;
  const delegatedScope = getDelegatedTaskScope(input.sessionId);
  const registry = new TaskRegistry(taskStoreForExecutionScope(input.sessionId, delegatedScope?.ownerSessionId));
  const frozenPlanRef = `turn:${input.turnId}:generation:${input.generation}`;
  const hasDirectExecution = (await registry.listExecutions()).some(
    (execution) =>
      execution.mode === 'direct' && execution.frozenPlanRef === frozenPlanRef && !TERMINAL.has(execution.status),
  );
  if (hasDirectExecution) {
    await processSupervisor.joinExecutionProcesses(input.sessionId);
    if (processSupervisor.hasUnconfirmedProcesses(input.sessionId)) return;
    if (input.stopped) await settleUnfinishedDirectTasks(input);
  }
  if (input.stopped) await cancelPendingCreatedTasks(registry, frozenPlanRef);
}

/** How long turn_complete waits for delegated work to finish before the checklist reports what still runs. */
export const DELEGATION_JOIN_LIMIT_MS = 600_000;

/**
 * A declaration that closes the approved goal while delegated executions run waits for them instead of refusing: the
 * turn's own producers and each background execution are joined, bounded by the limit and the turn's abort. Returns what
 * the host did, for the tool result; whatever still runs afterwards is reported by the completion checklist.
 */
export async function joinActiveDelegations(input: {
  sessionId: string;
  turnHandle: TurnHandle;
  declaration: TurnCompletionDeclaration;
  joinExecution?: (executionId: string) => Promise<void>;
  limitMs?: number;
}): Promise<string | null> {
  const { sessionId, turnHandle, declaration } = input;
  const closes =
    turnHandle.requiresApprovedGoalClosure &&
    (declaration.disposition === 'completed' || isUserRequestedPartialDelivery(declaration));
  if (!closes) return null;
  const active = await listActiveDelegations(sessionId);
  if (!active.length) return null;
  const limitMs = input.limitMs ?? DELEGATION_JOIN_LIMIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
    turnHandle.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  try {
    const finished = Promise.allSettled([
      turnHandle.joinProducers(),
      ...active.map((execution) => input.joinExecution?.(execution.id)),
    ]);
    await Promise.race([finished, bound]);
  } finally {
    clearTimeout(timer);
  }
  const ids = active.map((execution) => execution.id).join(', ');
  const remaining = await listActiveDelegations(sessionId);
  return remaining.length
    ? `The host waited up to ${Math.round(limitMs / 1000)}s for delegated execution(s) ${ids}; ${remaining.map((execution) => execution.id).join(', ')} still running.`
    : `The host waited for delegated execution(s) ${ids} to finish before checking completion.`;
}
