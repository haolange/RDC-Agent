import { AppError } from '@shared/errors/appError';
/**
 * TaskTools — 把 TaskRegistry 暴露为 5 个 AgentTool。
 *
 * 工具列表：
 *  - `task_create`：批量创建任务；
 *  - `task_update`：更新任务（状态 / 描述 / 依赖）；
 *  - `task_get`：读取单个任务详情；
 *  - `task_list`：列出全部任务；
 *  - `task_stop`：cancel the owned execution and join it before terminalizing the Task.
 *
 * 设计要点：
 *  - 所有工具都是 `readonly` 权限提示（任务存储是 agent 自管的私有目录，
 *    不修改用户工程文件）；
 *  - 所有工具的返回值都是 `AgentToolResult`，content 全部为 `text` 类型；
 *  - 工厂函数 `createTaskTools(registry)` 接收一个共享的 `TaskRegistry` 实例，
 *    便于测试时注入临时目录。
 */

import {
  CompletionRequirementsSchema,
  EstimatedToolCallsSchema,
  TaskExecutionRequirementsSchema,
} from '@shared/types/taskExecution';
import {
  COMPLETION_REQUIREMENTS_JSON_SCHEMA,
  ESTIMATED_TOOL_CALLS_JSON_SCHEMA,
  TASK_EXECUTION_REQUIREMENTS_JSON_SCHEMA,
} from './taskExecutionSchemas';
import { COMPLETED_TASK_CONTINUATION, TaskRegistry, type TaskRecord, type TaskStatus } from './TaskRegistry';
import { readTaskBudgetSnapshot, type TaskLiveBudgetSnapshot } from './TaskBudgetSnapshot';
import { taskNumbers } from './taskProjection';
import type { CompletionRequirement } from '@shared/types/taskExecution';
import type { TaskExecutionRequirements } from './taskExecutionSchemas';
import type { AgentTool, AgentToolResult } from '../agent/AgentTool';
import type { StartTaskExecutionOptions } from './TaskContracts';
import type { RequestUsageSnapshot } from '../prompt/RequestUsageSnapshot';

export interface TaskToolExecutionContext {
  startOptions?: (
    taskId: string,
  ) => Omit<StartTaskExecutionOptions, 'mode'> | Promise<Omit<StartTaskExecutionOptions, 'mode'>>;
  readLiveBudget?: (rootBudgetId: string) => TaskLiveBudgetSnapshot | null;
  readRequestUsage?: () => RequestUsageSnapshot;
  getCreationTurnRef?: () => string | undefined;
  scopeRootTaskId?: string;
  requestCurrentTurnStop?: (taskId: string) => boolean;
}

/** 允许工具更新的状态值。 */
const ALLOWED_STATUS: TaskStatus[] = ['pending', 'in_progress', 'partial', 'blocked', 'completed', 'cancelled'];

/**
 * 基于一个 `TaskRegistry` 实例创建 5 个工具。
 *
 * @param registry 任务注册表实例。
 * @returns 工具数组：`[task_create, task_update, task_get, task_list, task_stop]`。
 */
export function createTaskTools(registry: TaskRegistry, context: TaskToolExecutionContext = {}): AgentTool[] {
  return [
    createTaskCreateTool(registry, context) as unknown as AgentTool,
    createTaskUpdateTool(registry, context) as unknown as AgentTool,
    createTaskGetTool(registry, context) as unknown as AgentTool,
    createTaskListTool(registry, context) as unknown as AgentTool,
    createTaskStopTool(registry, context) as unknown as AgentTool,
  ];
}

// ── task_create ───────────────────────────────────────────────

interface TaskCreateItem {
  subject: string;
  description?: string;
  blockedBy?: string[];
  completionRequirements?: CompletionRequirement[];
  parentTaskId?: string;
  executionRequirements?: TaskExecutionRequirements;
  estimatedToolCalls?: number;
}

interface TaskCreateParams {
  tasks: TaskCreateItem[];
}

/** Give only the start routes permitted by the current Task definition. */
function taskStartRoute(task: TaskRecord): string {
  const mode = task.executionRequirements?.mode;
  const direct = 'Direct: task_update(taskId, status=in_progress), work, then submit result.';
  const delegated = 'Delegated only: subagent(taskId) handles both start and settlement.';
  if (mode === 'subagent') return delegated;
  if (mode === 'direct') return direct;
  return direct + ' Or delegate via subagent(taskId).';
}

/** 构造 `task_create` 工具。 */
export function createTaskCreateTool(
  registry: TaskRegistry,
  context: TaskToolExecutionContext = {},
): AgentTool<TaskCreateParams, { ids: string[] }> {
  return {
    name: 'task_create',
    label: 'Create Tasks',
    description:
      'Create the full task list for this turn in one call. blockedBy accepts only existing Task IDs; Tasks created together receive their IDs in the result. If task_update is available, use those returned IDs with addBlockedBy to link same-batch prerequisites. For independent review, also set executionRequirements.independentOfTaskIds to the returned source IDs; waiting for a prerequisite alone does not bind independent review. Do this before starting work.',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              subject: {
                type: 'string',
                description: 'Brief imperative title',
              },
              description: {
                type: 'string',
                description: 'Detailed description',
              },
              blockedBy: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Existing prerequisite Task IDs only. Link prerequisites created in this same batch afterward using task_update and the returned IDs. Waiting for these keeps the new Task pending; dependencies are not a blocked execution outcome.',
              },
              completionRequirements: COMPLETION_REQUIREMENTS_JSON_SCHEMA,
              parentTaskId: { type: 'string', description: 'Optional parent logical Task id.' },
              executionRequirements: TASK_EXECUTION_REQUIREMENTS_JSON_SCHEMA,
              estimatedToolCalls: ESTIMATED_TOOL_CALLS_JSON_SCHEMA,
            },
            required: ['subject'],
          },
          description: 'Complete list of tasks to create together',
        },
      },
      required: ['tasks'],
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: false,
      concurrency: 'orchestration-serial',
      isDestructive: false,
      sideEffect: 'session',
      category: 'task',
      requiresApproval: false,
    },

    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      const items = readTaskItems(params).map((item) =>
        context.scopeRootTaskId && !item.parentTaskId ? { ...item, parentTaskId: context.scopeRootTaskId } : item,
      );
      for (const item of items) {
        if (item.parentTaskId) await assertTaskInScope(registry, item.parentTaskId, context.scopeRootTaskId, true);
        for (const dependencyId of item.blockedBy ?? []) {
          await assertTaskInScope(registry, dependencyId, context.scopeRootTaskId, false);
        }
      }
      const creationTurnRef = context.getCreationTurnRef?.();
      const created = await registry.createTasks(items.map((item) => ({ ...item, creationTurnRef })));
      const numbers = await sessionTaskNumbers(registry);
      let text = created
        .map((task) => {
          const depsText =
            task.blockedBy.length > 0
              ? ` (blockedBy: ${task.blockedBy.map((id) => taskReference(id, numbers)).join(', ')})`
              : '';
          return `Created ${taskReference(task.id, numbers)}: ${task.subject}${depsText} [${task.status}] ${taskStartRoute(task)}`;
        })
        .join('\n');
      if (created.length > 1)
        text +=
          '\nIf task_update is available, link prerequisites among these new Tasks using their returned IDs and addBlockedBy before starting work. For independent review, also set executionRequirements.independentOfTaskIds to the source IDs while preserving the review mode, profile and required Skills; blockedBy alone is not independence.';

      return {
        content: [{ type: 'text', text }],
        details: { ids: created.map((task) => task.id) },
      } satisfies AgentToolResult<{ ids: string[] }>;
    },
  };
}

// ── task_update ───────────────────────────────────────────────

const SETTLING_STATUSES = ['completed', 'partial', 'blocked'] as const satisfies readonly TaskStatus[];

interface TaskUpdateParams {
  taskId: string;
  status?: TaskStatus;
  resumeCancelled?: boolean;
  statusReason?: string;
  subject?: string;
  description?: string;
  owner?: string;
  addBlockedBy?: string[];
  addBlocks?: string[];
  removeBlockedBy?: string[];
  metadata?: Record<string, unknown>;
  executionRequirements?: Partial<TaskExecutionRequirements>;
  estimatedToolCalls?: number;
  result?: {
    disposition: (typeof SETTLING_STATUSES)[number];
    summary: string;
    outputs: Record<string, string>;
    missingRequirements?: string[];
    resultRef?: string;
  };
}

interface TaskUpdateDetails {
  id: string;
  status: TaskStatus;
  unblocked: string[];
}

const TASK_UPDATE_DESCRIPTION =
  "Direct work: task_update(taskId, status=in_progress) starts one execution. Do the work, then send taskId and result in a separate call. The status defaults to result.disposition and must match it. Delegated work: subagent with taskId starts and settles the execution in both wait and background modes. Without taskId it changes no Task. Unfinished prerequisites keep a Task pending. Before any execution, record a real obstacle with status=blocked and statusReason alone. Repeating a status alone changes nothing. To continue work (including a completed Task or a review of new material), start another execution on the same Task; prior results and consumption remain. After explicit user continuation in a later turn and all producers joined, resumeCancelled=true can resume a cancelled goal. Put inline answers in result.outputs and omit resultRef. A source Task for independent review must instead also reference the saved result. For a workspace text result, a permitted read_file with pinEvidence=true can provide a session URI for the returned window; verify completeness and explicitly grant every needed window. A later revision is a different result version. status=pending cannot release an active execution. Use task_get to inspect currentExecutionId before starting again. executionRequirements may carry only the fields to change; they merge into the Task's current requirements. removeBlockedBy drops prerequisite edges, for example one that was cancelled. Omit status for description or metadata edits.";

const TASK_UPDATE_PARAMETERS: AgentTool['parameters'] = {
  type: 'object',
  properties: {
    taskId: { type: 'string' },
    status: {
      type: 'string',
      enum: ALLOWED_STATUS,
      description:
        'Start direct work with in_progress alone. Only an active direct execution can become completed or partial. Cancel with status=cancelled alone.',
    },
    statusReason: { type: 'string' },
    resumeCancelled: {
      type: 'boolean',
      description:
        'Only with status=in_progress after explicit user continuation in a later owning turn; preserve the cancelled execution and all consumed budgets.',
    },
    subject: { type: 'string' },
    description: { type: 'string' },
    owner: { type: 'string' },
    addBlockedBy: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Existing prerequisite Task IDs, including IDs returned by the same task_create batch. Add dependencies before starting work; omit status in this update.',
    },
    removeBlockedBy: {
      type: 'array',
      items: { type: 'string' },
      description:
        "Prerequisite Task IDs to drop from blockedBy (the prerequisite's blocks list is updated too), so a Task is not stuck on a cancelled or no-longer-needed one. Omit status in this update.",
    },
    addBlocks: { type: 'array', items: { type: 'string' } },
    metadata: { type: 'object' },
    executionRequirements: {
      ...TASK_EXECUTION_REQUIREMENTS_JSON_SCHEMA,
      required: [],
      description: `${TASK_EXECUTION_REQUIREMENTS_JSON_SCHEMA.description} In task_update only the fields to change are needed; they merge into the Task's current requirements, and the merged result is validated.`,
    },
    estimatedToolCalls: ESTIMATED_TOOL_CALLS_JSON_SCHEMA,
    result: {
      type: 'object',
      description:
        'Settle a started direct execution. For partial work, list remaining gaps in result.missingRequirements.',
      properties: {
        disposition: { type: 'string', enum: [...SETTLING_STATUSES] },
        summary: { type: 'string' },
        outputs: {
          type: 'object',
          description: 'Values are strings; a list of strings is joined with ", ".',
        },
        missingRequirements: { type: 'array', items: { type: 'string' } },
        resultRef: {
          type: 'string',
          description:
            'Omit for inline answers. Only for a saved result: its exact session:// URI, never answer text or a supporting receipt. A record ID or older version resolves to the current version when unambiguous. The host binds its hash.',
        },
      },
      required: ['disposition', 'summary', 'outputs'],
    },
  },
  required: ['taskId'],
};

/** 构造 `task_update` 工具。 */
export function createTaskUpdateTool(
  registry: TaskRegistry,
  context: TaskToolExecutionContext = {},
): AgentTool<TaskUpdateParams, TaskUpdateDetails> {
  return {
    name: 'task_update',
    label: 'Update Task',
    description: TASK_UPDATE_DESCRIPTION,
    parameters: TASK_UPDATE_PARAMETERS,
    permissionHint: 'readonly',
    spec: {
      isReadOnly: false,
      concurrency: 'orchestration-serial',
      isDestructive: false,
      sideEffect: 'session',
      category: 'task',
      requiresApproval: false,
    },

    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      return executeTaskUpdate(registry, context, params);
    },
  };
}

/** What a status update does to a Task; each branch is the one place the program already knows the answer. */
async function applyStatusUpdate(
  registry: TaskRegistry,
  context: TaskToolExecutionContext,
  input: {
    task: TaskRecord;
    status: TaskStatus | undefined;
    statusReason: string | undefined;
    resumeCancelled: boolean;
    definition: ReturnType<typeof readDefinitionUpdates>;
    result: TaskUpdateParams['result'];
    notes: string[];
  },
): Promise<TaskRecord> {
  const { task, status, statusReason, resumeCancelled, definition, result, notes } = input;
  const taskId = task.id;
  if (status === 'in_progress') {
    const startOptions = await context.startOptions?.(taskId);
    await registry.startExecution(taskId, { mode: 'direct', ...startOptions, resumeCancelled });
    const keys = task.completionRequirements.map(({ key }) => key);
    if (keys.length)
      notes.push(
        `Deliver ${JSON.stringify(keys)} in result.outputs. For inline answers omit resultRef; a source for independent review needs a saved result URI.`,
      );
    return (await registry.getTask(taskId))!;
  }
  if (status === 'cancelled') {
    if (context.requestCurrentTurnStop?.(taskId)) return (await registry.getTask(taskId))!;
    return registry.cancelTask(taskId, statusReason ?? 'Cancelled by task owner.');
  }
  if (status === 'blocked' && task.executionIds.length === 0) {
    if (result)
      throw new AppError(
        'TASK_STATE_INVALID',
        'This Task has no execution to receive a result. Record the obstacle with status=blocked and statusReason alone.',
      );
    // A Task that never started has no execution to settle; its obstacle is its status reason.
    notes.push('The Task had not started, so it was blocked without an execution.');
    return registry.updateTask(taskId, { status, statusReason });
  }
  if (status === 'completed' || status === 'partial' || status === 'blocked') {
    if (!task.currentExecutionId)
      throw new AppError(
        'TASK_STATE_INVALID',
        `Task ${task.id} is ${task.status} with no execution. ${taskStartRoute(task)}`,
      );
    const execution = await registry.getExecution(task.currentExecutionId);
    if (!execution) throw new AppError('TASK_STATE_INVALID', 'Current task execution is missing.');
    if (execution.mode !== 'direct')
      throw new AppError(
        'TASK_STATE_INVALID',
        'Managed subagent and handoff executions are settled by their execution owner.',
      );
    const effective = result ?? { disposition: status, summary: statusReason ?? `Task ${status}.`, outputs: {} };
    await registry.settleExecution(execution.id, {
      status,
      result: await withResultHash(registry, effective, notes),
      expectedGeneration: execution.generation,
    });
    return (await registry.getTask(taskId))!;
  }
  return registry.updateTask(taskId, { status, statusReason, ...definition });
}

async function executeTaskUpdate(
  registry: TaskRegistry,
  context: TaskToolExecutionContext,
  params: TaskUpdateParams,
): Promise<AgentToolResult<TaskUpdateDetails>> {
  const taskId = readString(params, 'taskId', true);
  await assertTaskInScope(registry, taskId, context.scopeRootTaskId, false);
  const notes: string[] = [];
  const definition = readDefinitionUpdates(params);
  const result = readCompletionResult(params.result, notes);
  const given = readEnum(params, 'status', ALLOWED_STATUS);
  const derived = given ? undefined : result?.disposition;
  if (derived) notes.push(`status was taken from result.disposition: ${derived}.`);
  const status = given ?? derived;
  if (definition.executionRequirements && status && status !== 'pending')
    throw new AppError(
      'TASK_EXECUTION_REQUIREMENTS',
      'revise requirements separately before starting or settling work.',
    );
  if (params.resumeCancelled !== undefined && typeof params.resumeCancelled !== 'boolean')
    throw new AppError('TASK_ARGUMENT_INVALID', 'resumeCancelled must be boolean.');
  const resumeCancelled = params.resumeCancelled === true;
  if (resumeCancelled && (status !== 'in_progress' || context.scopeRootTaskId)) {
    throw new AppError(
      'TASK_STATE_INVALID',
      'Cancelled Task continuation requires status=in_progress in the owning non-delegated turn.',
    );
  }
  const statusReason = readString(params, 'statusReason', false);
  // Every relation operation updates the reciprocal record. A delegated agent must not use an edge to modify a task
  // outside its subtree.
  const linked = [
    ...(definition.addBlockedBy ?? []),
    ...(definition.addBlocks ?? []),
    ...(definition.removeBlockedBy ?? []),
  ];
  for (const linkedTaskId of linked) await assertTaskInScope(registry, linkedTaskId, context.scopeRootTaskId, false);
  if (result && status !== result.disposition) {
    throw new AppError(
      'TASK_STATE_INVALID',
      'Task result must accompany its matching status or omit status to use result.disposition. Start or cancel separately without result.',
    );
  }
  const task = await registry.getTask(taskId);
  if (!task) throw new AppError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  const definitionChanged = hasDefinitionUpdates(definition);
  if (status && definitionChanged) {
    if (task.status === 'completed')
      throw new AppError(
        'TASK_STATE_INVALID',
        `Completed Task definitions cannot change. ${COMPLETED_TASK_CONTINUATION}`,
      );
    throw new AppError('TASK_STATE_INVALID', 'Status transitions cannot be combined with task definition updates.');
  }
  if (status && !result && !definitionChanged && task.status === status && !params.resumeCancelled) {
    const numbers = await sessionTaskNumbers(registry);
    return textResult(
      task,
      [`Task ${taskReference(task.id, numbers)} is already ${status}; nothing changed.`],
      notes,
      [],
      numbers,
    );
  }
  const updated = await applyStatusUpdate(registry, context, {
    task,
    status,
    statusReason,
    resumeCancelled,
    definition,
    result,
    notes,
  });
  if (definitionChanged && updated.status === 'pending') notes.push(taskStartRoute(updated));
  const unblocked = status === 'completed' || status === 'partial' ? await registry.getUnblockedTasks(updated.id) : [];
  const numbers = await sessionTaskNumbers(registry);
  return textResult(
    updated,
    [`Updated ${taskReference(updated.id, numbers)}: ${updated.subject} [${updated.status}]`],
    notes,
    unblocked,
    numbers,
  );
}

function textResult(
  task: TaskRecord,
  lines: string[],
  notes: readonly string[],
  unblocked: readonly TaskRecord[],
  numbers: ReadonlyMap<string, number>,
): AgentToolResult<TaskUpdateDetails> {
  const text = [
    ...lines,
    ...(unblocked.length > 0
      ? [`Unblocked: ${unblocked.map((t) => `${taskReference(t.id, numbers)} (${t.subject})`).join(', ')}`]
      : []),
    ...notes.map((note) => `Note: ${note}`),
  ];
  return {
    content: [{ type: 'text', text: text.join('\n') }],
    details: { id: task.id, status: task.status, unblocked: unblocked.map((t) => t.id) },
  };
}

// ── task_get ──────────────────────────────────────────────────

interface TaskGetParams {
  taskId: string;
}

/** 构造 `task_get` 工具。 */
export function createTaskGetTool(
  registry: TaskRegistry,
  context: TaskToolExecutionContext = {},
): AgentTool<TaskGetParams, { id: string; found: boolean }> {
  return {
    name: 'task_get',
    label: 'Get Task',
    description:
      'Get Task fields, budgetSnapshot (execution/root tool and time counters, live policy capacity and subagent admission), and requestUsage (committed model request attempts of the calling execution, of its descendants and in total, including auxiliary, failed and retried requests). Request counts are local attempt accounting, not provider billing or remaining quota. Null means unavailable. This read does not reserve resources or grant permissions; delegated work still needs an accepted Capsule allocation.',
    pollable: true,
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
      },
      required: ['taskId'],
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'task',
      requiresApproval: false,
    },

    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      const taskId = readString(params, 'taskId', true);
      await assertTaskInScope(registry, taskId, context.scopeRootTaskId, false);
      const task = await registry.getProjectedTask(taskId);
      if (!task) {
        return {
          content: [{ type: 'text', text: `Task not found: ${taskId}` }],
          details: { id: taskId, found: false },
        } satisfies AgentToolResult<{ id: string; found: boolean }>;
      }
      const budgetSnapshot = await readTaskBudgetSnapshot(registry, task, context.readLiveBudget);
      const requestUsage = context.readRequestUsage?.() ?? null;
      throwIfAborted(signal);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ...task, budgetSnapshot, requestUsage }, null, 2) }],
        details: { id: task.id, found: true },
      } satisfies AgentToolResult<{ id: string; found: boolean }>;
    },
  };
}

// ── task_list ─────────────────────────────────────────────────

/** 构造 `task_list` 工具。 */
export function createTaskListTool(
  registry: TaskRegistry,
  context: TaskToolExecutionContext = {},
): AgentTool<Record<string, never>, { count: number }> {
  return {
    name: 'task_list',
    label: 'List Tasks',
    description: 'List all tasks with their current status',
    pollable: true,
    parameters: {
      type: 'object',
      properties: {},
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'shared',
      isDestructive: false,
      sideEffect: 'none',
      category: 'task',
      requiresApproval: false,
    },

    async execute(_toolCallId, _params, signal) {
      throwIfAborted(signal);
      const { tasks: allTasks } = await registry.readConsistentSnapshot();
      const tasks = context.scopeRootTaskId
        ? allTasks.filter((task) => isTaskInScope(task.id, context.scopeRootTaskId!, allTasks, false))
        : allTasks;
      if (tasks.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: 'No tasks. Use task_create to add some.',
            },
          ],
          details: { count: 0 },
        } satisfies AgentToolResult<{ count: number }>;
      }
      const numbers = taskNumbers(allTasks);
      const lines = tasks.map((task) => formatTaskLine(task, numbers));
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        details: { count: tasks.length },
      } satisfies AgentToolResult<{ count: number }>;
    },
  };
}

// ── task_stop ──────────────────────────────────────────────────

interface TaskStopParams {
  taskId: string;
}

/** Construct task_stop: cancel and join its execution tree before terminalizing. */
export function createTaskStopTool(
  registry: TaskRegistry,
  context: TaskToolExecutionContext = {},
): AgentTool<TaskStopParams, { id: string }> {
  return {
    name: 'task_stop',
    label: 'Stop Task',
    description: 'Cancel a Task execution tree, wait for managed producers to stop, then record the terminal state.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'ID of the task to stop' },
      },
      required: ['taskId'],
    },
    permissionHint: 'readonly',
    spec: {
      isReadOnly: false,
      concurrency: 'orchestration-serial',
      isDestructive: false,
      sideEffect: 'session',
      category: 'task',
      requiresApproval: false,
    },

    async execute(_toolCallId, params, signal) {
      throwIfAborted(signal);
      const taskId = readString(params, 'taskId', true);
      await assertTaskInScope(registry, taskId, context.scopeRootTaskId, false);
      const task = await registry.getTask(taskId);
      if (!task) {
        return {
          content: [{ type: 'text', text: `Task not found: ${taskId}` }],
          details: { id: taskId },
        } satisfies AgentToolResult<{ id: string }>;
      }
      if (context.requestCurrentTurnStop?.(taskId)) {
        return {
          content: [
            {
              type: 'text',
              text: `Stop requested for ${taskId}; terminal state will be recorded after its turn producers join.`,
            },
          ],
          details: { id: taskId },
        } satisfies AgentToolResult<{ id: string }>;
      }
      await registry.cancelTask(taskId, 'Stopped by task owner.');
      return {
        content: [
          {
            type: 'text',
            text: `Stopped ${taskReference(taskId, await sessionTaskNumbers(registry))}: ${task.subject}`,
          },
        ],
        details: { id: taskId },
      } satisfies AgentToolResult<{ id: string }>;
    },
  };
}

async function assertTaskInScope(
  registry: TaskRegistry,
  taskId: string,
  rootTaskId: string | undefined,
  allowRoot: boolean,
): Promise<void> {
  if (!rootTaskId) return;
  const tasks = await registry.listTasks();
  if (!isTaskInScope(taskId, rootTaskId, tasks, allowRoot))
    throw new AppError(
      'TASK_SCOPE_DENIED',
      `delegated agents may access only descendants of their owning Task ${rootTaskId}; ${taskId} is not one${allowRoot ? '' : ' (nor may they change the owning Task itself)'}. Create the Task with parentTaskId ${rootTaskId} to work under it.`,
    );
}

function isTaskInScope(taskId: string, rootTaskId: string, tasks: readonly TaskRecord[], allowRoot: boolean): boolean {
  if (taskId === rootTaskId) return allowRoot;
  let current = tasks.find((task) => task.id === taskId);
  while (current?.parentTaskId) {
    if (current.parentTaskId === rootTaskId) return true;
    current = tasks.find((task) => task.id === current!.parentTaskId);
  }
  return false;
}

// ── 共享辅助 ──────────────────────────────────────────────────

/** 在 abort 信号已触发时抛出错误，供 ToolRegistry 转换成错误结果。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

/** 从未知入参中读取字符串字段；`required` 时为空会抛错。 */
function readString(params: object, key: string, required: true): string;

function readString(params: object, key: string, required: false): string | undefined;

function readString(params: object, key: string, required: boolean): string | undefined {
  const value = (params as Record<string, unknown>)[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw new AppError('TASK_ARGUMENT_INVALID', `参数 "${key}" 不能为空`);
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new AppError('TASK_ARGUMENT_INVALID', `参数 "${key}" 必须是字符串`);
  }
  return value;
}

/** 读取 task_create 的唯一批量入参。 */
function readTaskItems(params: object): TaskCreateItem[] {
  const value = (params as Record<string, unknown>).tasks;
  if (!Array.isArray(value) || value.length === 0) {
    throw new AppError('TASK_ARGUMENT_INVALID', '参数 "tasks" 必须是非空数组');
  }
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppError('TASK_ARGUMENT_INVALID', `参数 "tasks[${index}]" 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    const subject = readString(record, 'subject', true);
    return {
      subject,
      description: readString(record, 'description', false),
      blockedBy: readStringArray(record, 'blockedBy'),
      completionRequirements:
        record.completionRequirements === undefined
          ? undefined
          : CompletionRequirementsSchema.parse(record.completionRequirements),
      parentTaskId: readString(record, 'parentTaskId', false),
      executionRequirements:
        record.executionRequirements === undefined
          ? undefined
          : TaskExecutionRequirementsSchema.parse(record.executionRequirements),
      estimatedToolCalls: readEstimatedToolCalls(record),
    };
  });
}

function readEstimatedToolCalls(record: { estimatedToolCalls?: unknown }): number | undefined {
  return record.estimatedToolCalls === undefined
    ? undefined
    : EstimatedToolCallsSchema.parse(record.estimatedToolCalls);
}

/** The definition fields a task_update carries, read and validated once at the tool boundary. */
function readDefinitionUpdates(params: TaskUpdateParams) {
  return {
    subject: readString(params, 'subject', false),
    description: readString(params, 'description', false),
    owner: readString(params, 'owner', false),
    addBlockedBy: readStringArray(params, 'addBlockedBy'),
    addBlocks: readStringArray(params, 'addBlocks'),
    removeBlockedBy: readStringArray(params, 'removeBlockedBy'),
    metadata:
      params.metadata && typeof params.metadata === 'object' ? (params.metadata as Record<string, unknown>) : undefined,
    executionRequirements: readExecutionRequirementsPatch(params.executionRequirements),
    estimatedToolCalls: readEstimatedToolCalls(params),
  };
}

/** The fields of a requirements update; the registry merges them into the Task's own and validates the whole. */
function readExecutionRequirementsPatch(value: unknown): Partial<TaskExecutionRequirements> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError('TASK_ARGUMENT_INVALID', '参数 "executionRequirements" 必须是对象');
  return value as Partial<TaskExecutionRequirements>;
}

function hasDefinitionUpdates(definition: ReturnType<typeof readDefinitionUpdates>): boolean {
  return Object.values(definition).some((value) => (Array.isArray(value) ? value.length > 0 : value !== undefined));
}

type ResultWithHash = NonNullable<TaskUpdateParams['result']> & { resultHash?: string };

/** The model names its result by reference; the host resolves it to the current result and binds that hash. */
async function withResultHash(
  registry: TaskRegistry,
  result: NonNullable<TaskUpdateParams['result']>,
  notes: string[],
): Promise<ResultWithHash> {
  if (!result.resultRef) return result;
  const resolved = await registry.resolveResultReference(result.resultRef);
  if (resolved.note) notes.push(resolved.note);
  return { ...result, resultRef: resolved.uri, resultHash: resolved.hash };
}

function readCompletionResult(value: unknown, notes: string[]): TaskUpdateParams['result'] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AppError('TASK_ARGUMENT_INVALID', '参数 "result" 必须是对象');
  const record = value as Record<string, unknown>;
  const disposition = readEnum(record, 'disposition', SETTLING_STATUSES);
  const summary = readString(record, 'summary', true);
  if (!disposition) throw new AppError('TASK_ARGUMENT_INVALID', '参数 "result.disposition" 不能为空');
  const outputsValue = record.outputs;
  if (!outputsValue || typeof outputsValue !== 'object' || Array.isArray(outputsValue))
    throw new AppError('TASK_ARGUMENT_INVALID', '参数 "result.outputs" 必须是对象');
  const outputs: Record<string, string> = {};
  for (const [key, item] of Object.entries(outputsValue)) {
    if (Array.isArray(item) && item.every((entry) => typeof entry === 'string')) {
      outputs[key] = item.join(', ');
      notes.push(`result.outputs.${key} was a list of strings and was joined with ", ".`);
      continue;
    }
    if (typeof item !== 'string')
      throw new AppError('TASK_ARGUMENT_INVALID', `参数 "result.outputs.${key}" 必须是字符串（或字符串数组）`);
    outputs[key] = item;
  }
  return {
    disposition,
    summary,
    outputs,
    missingRequirements: readStringArray(record, 'missingRequirements'),
    resultRef: readString(record, 'resultRef', false),
  };
}

/** 从未知入参中读取字符串数组字段。 */
function readStringArray(params: object, key: string): string[] | undefined {
  const value = (params as Record<string, unknown>)[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new AppError('TASK_ARGUMENT_INVALID', `参数 "${key}" 必须是字符串数组`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new AppError('TASK_ARGUMENT_INVALID', `参数 "${key}" 中存在非法元素`);
    }
    out.push(item);
  }
  return out;
}

/** 读取受限的枚举字段；不在白名单内时抛错。 */
function readEnum<T extends string>(params: object, key: string, allowed: readonly T[]): T | undefined {
  const value = (params as Record<string, unknown>)[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new AppError('TASK_ARGUMENT_INVALID', `参数 "${key}" 必须是以下之一：${allowed.join(', ')}`);
  }
  return value as T;
}

/**
 * How a Task is named in tool output: its session number, the name people see ("任务 3"), then the ID the tools take.
 * A Task outside this session's numbering keeps its ID alone.
 */
function taskReference(taskId: string, numbers: ReadonlyMap<string, number>): string {
  const number = numbers.get(taskId);
  return number === undefined ? taskId : `#${number} ${taskId}`;
}

async function sessionTaskNumbers(registry: TaskRegistry): Promise<Map<string, number>> {
  return taskNumbers((await registry.readConsistentSnapshot()).tasks);
}

/** 任务行格式化（用于 task_list 输出）。 */
function formatTaskLine(task: TaskRecord, numbers: ReadonlyMap<string, number>): string {
  const icon = STATUS_ICON[task.status];
  const owner = task.owner ? ` [${task.owner}]` : '';
  const deps =
    task.blockedBy.length > 0
      ? ` (blockedBy: ${task.blockedBy.map((id) => taskReference(id, numbers)).join(', ')})`
      : '';
  const reason = task.statusReason ? ` — ${task.statusReason}` : '';
  return `  ${icon} ${taskReference(task.id, numbers)}: ${task.subject} [${task.status}]${owner}${deps}${reason}`;
}

const STATUS_ICON: Record<TaskStatus, string> = {
  pending: '○',
  in_progress: '●',
  partial: '◐',
  blocked: '!',
  completed: '✓',
  cancelled: '×',
};
