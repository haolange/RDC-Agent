import { AppError } from '@shared/errors/appError';
/**
 * Pure rules of the Task registry: settlement results, terminal states, id lists, the
 * descendant tree, and inherited / validated execution budgets.
 */

import type {
  SettleTaskExecutionOptions,
  StartTaskExecutionOptions,
  TaskCompletionResult,
  TaskExecutionRecord,
  TaskRecord,
  TaskRootBudgetRecord,
  TaskStatus,
} from './TaskContracts';

export function validateResult(result: TaskCompletionResult, status: string): void {
  if (!result.summary.trim()) throw new AppError('TASK_ARGUMENT_INVALID', 'Execution result summary is required.');
  if (Boolean(result.resultRef) !== Boolean(result.resultHash))
    throw new AppError('TASK_ARGUMENT_INVALID', 'Execution result reference and hash must be provided together.');
  const expected = status === 'failed' || status === 'interrupted' ? 'blocked' : status;
  if (result.disposition !== expected)
    throw new AppError('TASK_ARGUMENT_INVALID', `${status} execution requires ${expected} disposition.`);
}
export function sameSettlement(execution: TaskExecutionRecord, options: SettleTaskExecutionOptions): boolean {
  return execution.status === options.status && JSON.stringify(execution.result) === JSON.stringify(options.result);
}
export function isTerminalExecutionStatus(status: TaskExecutionRecord['status']): boolean {
  return (
    status === 'completed' ||
    status === 'partial' ||
    status === 'blocked' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  );
}
export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'cancelled';
}
export function dedupeIds(values: readonly string[]): string[] {
  return [...new Set(values.filter((x) => typeof x === 'string' && x.length > 0))];
}
export function appendUnique(target: string[], incoming: readonly string[]): string[] {
  const added: string[] = [];
  for (const value of incoming)
    if (!target.includes(value)) {
      target.push(value);
      added.push(value);
    }
  return added;
}
export function collectDescendants(parentId: string, tasks: readonly TaskRecord[]): TaskRecord[] {
  const result: TaskRecord[] = [];
  const pending = [parentId];
  while (pending.length) {
    const current = pending.pop()!;
    for (const task of tasks)
      if (task.parentTaskId === current && !result.some((entry) => entry.id === task.id)) {
        result.push(task);
        pending.push(task.id);
      }
  }
  return result;
}

/**
 * The limits of a new execution: the ones its start gives, or for a direct restart that gives none the previous
 * execution's caps (never its deadline, which may have passed), and never more than the parent execution's. Each
 * execution counts its own consumption from what the start gives; the root budget counts it across executions.
 */
export function inheritBudget(
  requested: StartTaskExecutionOptions['budget'],
  previous?: TaskExecutionRecord['budget'],
  parent?: TaskExecutionRecord['budget'],
): TaskExecutionRecord['budget'] {
  const own =
    requested ??
    (previous
      ? {
          maxToolCalls: previous.maxToolCalls,
          maxSubagents: previous.maxSubagents,
          maxChildDepth: previous.maxChildDepth,
        }
      : undefined);
  const sources = [own, parent].filter((value): value is NonNullable<typeof value> => Boolean(value));
  const minimum = (key: 'maxToolCalls' | 'maxSubagents' | 'maxChildDepth' | 'deadlineAt'): number | undefined => {
    const values = sources
      .map((source) => (source as Partial<Record<typeof key, number>>)[key])
      .filter((value): value is number => typeof value === 'number');
    return values.length ? Math.min(...values) : undefined;
  };
  return {
    maxToolCalls: minimum('maxToolCalls'),
    toolCalls: requested?.toolCalls ?? 0,
    maxSubagents: minimum('maxSubagents'),
    subagents: requested?.subagents ?? 0,
    maxChildDepth: minimum('maxChildDepth'),
    childDepth: requested?.childDepth ?? 0,
    deadlineAt: minimum('deadlineAt'),
    startedAt: Date.now(),
  };
}

export function validateBudget(budget: TaskExecutionRecord['budget'], requireRemainingTime = false): void {
  const nonNegative = ['toolCalls', 'subagents', 'childDepth'] as const;
  const optionalNonNegative = ['maxToolCalls', 'maxSubagents', 'maxChildDepth'] as const;
  for (const key of nonNegative)
    if (!Number.isFinite(budget[key]) || budget[key] < 0)
      throw new AppError('TASK_ARGUMENT_INVALID', `Invalid task execution budget: ${key}.`);
  for (const key of optionalNonNegative)
    if (budget[key] !== undefined && (!Number.isFinite(budget[key]) || budget[key]! < 0))
      throw new AppError('TASK_ARGUMENT_INVALID', `Invalid task execution budget: ${key}.`);
  if (budget.maxToolCalls !== undefined && budget.toolCalls > budget.maxToolCalls)
    throw new AppError(
      'TASK_STATE_INVALID',
      `Task execution tool-call budget is already exhausted: consumed ${budget.toolCalls} of ${budget.maxToolCalls}.`,
    );
  if (budget.maxSubagents !== undefined && budget.subagents > budget.maxSubagents)
    throw new AppError(
      'TASK_STATE_INVALID',
      `Task execution subagent budget is already exhausted: started ${budget.subagents} of ${budget.maxSubagents}.`,
    );
  if (budget.maxChildDepth !== undefined && budget.childDepth > budget.maxChildDepth)
    throw new AppError(
      'TASK_STATE_INVALID',
      `Task execution child-depth budget is exceeded: depth ${budget.childDepth} of at most ${budget.maxChildDepth}.`,
    );
  if (
    !Number.isFinite(budget.startedAt) ||
    (budget.deadlineAt !== undefined && (!Number.isFinite(budget.deadlineAt) || budget.deadlineAt < 0))
  )
    throw new AppError('TASK_ARGUMENT_INVALID', 'Task execution deadline is invalid.');
  // A running execution may report its final usage after its deadline. The
  // deadline still bars starting a new execution, but must not prevent the
  // expired execution from recording consumption and settling its result.
  if (requireRemainingTime && budget.deadlineAt !== undefined && budget.deadlineAt <= Date.now())
    throw new AppError(
      'TASK_STATE_INVALID',
      `Task execution deadline is expired: it ended at ${new Date(budget.deadlineAt).toISOString()}.`,
    );
}

export function validateRootBudget(budget: TaskRootBudgetRecord): void {
  const values = [
    budget.toolCalls,
    budget.subagents,
    budget.maxToolCalls,
    budget.maxSubagents,
    budget.maxChildDepth,
    budget.deadlineAt,
    budget.startedAt,
    budget.updatedAt,
  ];
  if (values.some((value) => !Number.isFinite(value) || value < 0))
    throw new AppError('TASK_ARGUMENT_INVALID', 'Invalid root Task budget.');
  const exhausted = rootBudgetExhaustion(budget);
  if (budget.toolCalls > budget.maxToolCalls || budget.subagents > budget.maxSubagents) {
    throw new AppError('TASK_STATE_INVALID', exhausted ?? 'Root Task budget is exhausted.');
  }
}

/** The limit a root budget has reached, with its cap and what was used, or null while it has capacity. */
export function rootBudgetExhaustion(budget: TaskRootBudgetRecord): string | null {
  const reached: string[] = [];
  if (budget.deadlineAt <= Date.now()) reached.push(`deadline ${new Date(budget.deadlineAt).toISOString()} has passed`);
  if (budget.toolCalls >= budget.maxToolCalls)
    reached.push(`tool calls ${budget.toolCalls} used of ${budget.maxToolCalls}`);
  if (budget.subagents > budget.maxSubagents)
    reached.push(`subagents ${budget.subagents} used of ${budget.maxSubagents}`);
  return reached.length ? `Root Task budget is exhausted: ${reached.join('; ')}.` : null;
}
