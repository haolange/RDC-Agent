import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import {
  TASK_EXECUTION_STATUSES,
  TaskExecutionPreparationSchema,
  type TaskExecutionPreparation,
} from '@shared/types/taskExecution';
import { AppError } from '@shared/errors/appError';
import { TaskExecutionRequirementsSchema } from '@shared/types/taskExecution';
import { writeFileAtomic } from '../../runtime/atomicFile';
import { StorageSchemaError } from '../../runtime/storedDocument';
import { TaskIndependentSourceSchema, TaskRuntimeEpochSchema } from './taskExecutionSchemas';
import { orderTasks } from './taskProjection';
import {
  TaskExecutionMessageSchema,
  TaskExecutionRecordSchema,
  TaskRecordSchema,
  TaskRootBudgetRecordSchema,
  type TaskCompletionResult,
  type TaskExecutionMessage,
  type TaskExecutionRecord,
  type TaskRecord,
  type TaskRootBudgetRecord,
} from './TaskContracts';
import type { TaskRuntimeEpoch } from './taskExecutionSchemas';
import type { EvidenceRecordCheck } from './taskDeliverables';

interface TaskStateDocument {
  tasks: Record<string, TaskRecord>;
  executions: Record<string, TaskExecutionRecord>;
  messages: Record<string, TaskExecutionMessage[]>;
  rootBudgets: Record<string, TaskRootBudgetRecord>;
}

const TaskStateDocumentSchema = z
  .object({
    tasks: z.record(z.string(), TaskRecordSchema),
    executions: z.record(z.string(), TaskExecutionRecordSchema),
    messages: z.record(z.string(), z.array(TaskExecutionMessageSchema)),
    rootBudgets: z.record(z.string(), TaskRootBudgetRecordSchema),
  })
  .strict();

/** task-state.json as written by this build; a file in any other format fails the strict schema and is left as it is. */
function parseTaskState(raw: string, statePath: string): TaskStateDocument {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new AppError('STORAGE_CORRUPT', `${statePath} is not JSON.`, { cause: error });
  }
  const state = TaskStateDocumentSchema.safeParse(value);
  if (!state.success)
    throw new AppError(
      'STORAGE_CORRUPT',
      `Malformed canonical task state in ${statePath}: ${z.prettifyError(state.error)}`,
    );
  validateState(state.data);
  return state.data;
}

export interface TaskStoreCommit {
  tasks?: TaskRecord[];
  executions?: TaskExecutionRecord[];
  messages?: TaskExecutionMessage[];
  rootBudgets?: TaskRootBudgetRecord[];
  deletedTaskIds?: string[];
}

export interface TaskStore {
  /**
   * The scope a write to this store is announced under (`taskChangeListeners`): the owning session for a session's
   * store, the transient scope for an unowned child's in-memory store. A store without one announces nothing.
   */
  readonly changeScope?: string;
  /** The current hash of a reviewable result, resolved by the host; null when nothing reviewable is there. */
  reviewArtifactHash?: (uri: string) => Promise<string | null>;
  /** The URIs of the current reviewable results a reference names (a record id, an older version); empty when none. */
  currentResultCandidates?: (ref: string) => Promise<string[]>;
  verifyRuntimeEpoch?: (epoch: TaskRuntimeEpoch, preparation: TaskExecutionPreparation) => Promise<boolean>;
  validateResultRef?: (task: TaskRecord, result: TaskCompletionResult) => Promise<boolean>;
  /** Open Challenges against the investigation records a result cites; they keep the Task from completing. */
  openChallengesForResult?: (result: TaskCompletionResult) => Promise<Array<{ challengeId: string; followUp: string }>>;
  /** The record IDs an evidence output names that resolve to no current investigation record. */
  unresolvedEvidenceRecords?: EvidenceRecordCheck;
  loadTask(id: string): Promise<TaskRecord | null>;
  saveTask(task: TaskRecord): Promise<void>;
  listTasks(): Promise<TaskRecord[]>;
  deleteTask(id: string): Promise<void>;
  loadExecution(id: string): Promise<TaskExecutionRecord | null>;
  saveExecution(execution: TaskExecutionRecord): Promise<void>;
  listExecutions(taskId?: string): Promise<TaskExecutionRecord[]>;
  appendMessage(message: TaskExecutionMessage): Promise<void>;
  listMessages(executionId: string, afterSequence?: number): Promise<TaskExecutionMessage[]>;
  loadRootBudget(id: string): Promise<TaskRootBudgetRecord | null>;
  saveRootBudget(budget: TaskRootBudgetRecord): Promise<void>;
  commit(changes: TaskStoreCommit): Promise<void>;
  withLock<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

const processLocks = new Map<string, Promise<void>>();
const initializations = new Map<string, Promise<void>>();

/** What a session's store announces under and resolves through its host; a bare store has none of them. */
export type FileTaskStoreHooks = Pick<
  TaskStore,
  | 'changeScope'
  | 'reviewArtifactHash'
  | 'currentResultCandidates'
  | 'verifyRuntimeEpoch'
  | 'validateResultRef'
  | 'openChallengesForResult'
  | 'unresolvedEvidenceRecords'
>;

export class FileTaskStore implements TaskStore {
  private readonly root: string;
  private readonly statePath: string;
  readonly changeScope?: string;
  readonly reviewArtifactHash?: TaskStore['reviewArtifactHash'];
  readonly currentResultCandidates?: TaskStore['currentResultCandidates'];
  readonly verifyRuntimeEpoch?: TaskStore['verifyRuntimeEpoch'];
  readonly validateResultRef?: TaskStore['validateResultRef'];
  readonly openChallengesForResult?: TaskStore['openChallengesForResult'];
  readonly unresolvedEvidenceRecords?: TaskStore['unresolvedEvidenceRecords'];

  constructor(tasksDir: string, hooks: FileTaskStoreHooks = {}) {
    this.root = path.resolve(tasksDir);
    this.statePath = path.join(this.root, 'task-state.json');
    this.changeScope = hooks.changeScope;
    this.reviewArtifactHash = hooks.reviewArtifactHash;
    this.currentResultCandidates = hooks.currentResultCandidates;
    this.verifyRuntimeEpoch = hooks.verifyRuntimeEpoch;
    this.validateResultRef = hooks.validateResultRef;
    this.openChallengesForResult = hooks.openChallengesForResult;
    this.unresolvedEvidenceRecords = hooks.unresolvedEvidenceRecords;
  }

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const name = `${this.root}:${key}`;
    const previous = processLocks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    processLocks.set(name, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (processLocks.get(name) === tail) processLocks.delete(name);
    }
  }

  async loadTask(id: string): Promise<TaskRecord | null> {
    return clone((await this.readState()).tasks[id] ?? null);
  }

  async saveTask(task: TaskRecord): Promise<void> {
    await this.commit({ tasks: [task] });
  }

  async listTasks(): Promise<TaskRecord[]> {
    return orderTasks(Object.values((await this.readState()).tasks).map(clone));
  }

  async deleteTask(id: string): Promise<void> {
    await this.commit({ deletedTaskIds: [id] });
  }

  async loadExecution(id: string): Promise<TaskExecutionRecord | null> {
    return clone((await this.readState()).executions[id] ?? null);
  }

  async saveExecution(execution: TaskExecutionRecord): Promise<void> {
    await this.commit({ executions: [execution] });
  }

  async listExecutions(taskId?: string): Promise<TaskExecutionRecord[]> {
    return Object.values((await this.readState()).executions)
      .filter((execution) => !taskId || execution.taskId === taskId)
      .map(clone)
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async appendMessage(message: TaskExecutionMessage): Promise<void> {
    await this.commit({ messages: [message] });
  }

  async listMessages(executionId: string, afterSequence = 0): Promise<TaskExecutionMessage[]> {
    return ((await this.readState()).messages[executionId] ?? [])
      .filter((message) => message.sequence > afterSequence)
      .map(clone)
      .sort((left, right) => left.sequence - right.sequence);
  }
  async loadRootBudget(id: string): Promise<TaskRootBudgetRecord | null> {
    return clone((await this.readState()).rootBudgets[id] ?? null);
  }
  async saveRootBudget(budget: TaskRootBudgetRecord): Promise<void> {
    await this.commit({ rootBudgets: [budget] });
  }

  async commit(changes: TaskStoreCommit): Promise<void> {
    await this.ensureInitialized();
    const state = await this.readStateFile();
    for (const task of changes.tasks ?? []) state.tasks[task.id] = clone(task);
    for (const execution of changes.executions ?? []) state.executions[execution.id] = clone(execution);
    for (const message of changes.messages ?? []) {
      const entries = state.messages[message.executionId] ?? [];
      if (entries.some((entry) => entry.id === message.id))
        throw new AppError('TASK_STATE_INVALID', `Duplicate task message: ${message.id}`);
      state.messages[message.executionId] = [...entries, clone(message)];
    }
    for (const budget of changes.rootBudgets ?? []) state.rootBudgets[budget.id] = clone(budget);
    for (const id of changes.deletedTaskIds ?? []) delete state.tasks[id];
    await this.writeState(state);
  }

  private async readState(): Promise<TaskStateDocument> {
    const pending = initializations.get(this.root);
    if (pending) await pending;
    try {
      return await this.readStateFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw error;
    }
    // A first writer may have started while the missing state was being read.
    const current = initializations.get(this.root);
    if (current && current !== pending) {
      await current;
      return this.readStateFile();
    }
    if (entries.length) throw unknownTaskStorage(this.root);
    return emptyState();
  }

  private async ensureInitialized(): Promise<void> {
    let pending = initializations.get(this.root);
    if (!pending) {
      pending = this.initialize();
      initializations.set(this.root, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (initializations.get(this.root) === pending) initializations.delete(this.root);
      throw error;
    }
  }

  private async initialize(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
    try {
      await this.readStateFile();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if ((await fs.readdir(this.root)).length) throw unknownTaskStorage(this.root);
    await this.writeState(emptyState());
  }

  /** A missing task-state.json rejects with ENOENT; a damaged one with `STORAGE_CORRUPT`. */
  private async readStateFile(): Promise<TaskStateDocument> {
    return parseTaskState(await fs.readFile(this.statePath, 'utf8'), this.statePath);
  }

  private async writeState(state: TaskStateDocument): Promise<void> {
    validateState(state);
    await writeFileAtomic(this.statePath, Buffer.from(`${JSON.stringify(state, null, 2)}\n`, 'utf8'));
  }
}

export class MemoryTaskStore implements TaskStore {
  private state = emptyState();
  private locks = new Map<string, Promise<void>>();

  constructor(readonly changeScope?: string) {}

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  async loadTask(id: string): Promise<TaskRecord | null> {
    return clone(this.state.tasks[id] ?? null);
  }
  async saveTask(task: TaskRecord): Promise<void> {
    await this.commit({ tasks: [task] });
  }
  async listTasks(): Promise<TaskRecord[]> {
    return orderTasks(Object.values(this.state.tasks).map(clone));
  }
  async deleteTask(id: string): Promise<void> {
    await this.commit({ deletedTaskIds: [id] });
  }
  async loadExecution(id: string): Promise<TaskExecutionRecord | null> {
    return clone(this.state.executions[id] ?? null);
  }
  async saveExecution(execution: TaskExecutionRecord): Promise<void> {
    await this.commit({ executions: [execution] });
  }
  async listExecutions(taskId?: string): Promise<TaskExecutionRecord[]> {
    return Object.values(this.state.executions)
      .filter((entry) => !taskId || entry.taskId === taskId)
      .map(clone);
  }
  async appendMessage(message: TaskExecutionMessage): Promise<void> {
    await this.commit({ messages: [message] });
  }
  async listMessages(id: string, after = 0): Promise<TaskExecutionMessage[]> {
    return (this.state.messages[id] ?? []).filter((entry) => entry.sequence > after).map(clone);
  }
  async loadRootBudget(id: string): Promise<TaskRootBudgetRecord | null> {
    return clone(this.state.rootBudgets[id] ?? null);
  }
  async saveRootBudget(budget: TaskRootBudgetRecord): Promise<void> {
    await this.commit({ rootBudgets: [budget] });
  }
  async commit(changes: TaskStoreCommit): Promise<void> {
    const next = clone(this.state);
    for (const task of changes.tasks ?? []) next.tasks[task.id] = clone(task);
    for (const execution of changes.executions ?? []) next.executions[execution.id] = clone(execution);
    for (const message of changes.messages ?? [])
      next.messages[message.executionId] = [...(next.messages[message.executionId] ?? []), clone(message)];
    for (const budget of changes.rootBudgets ?? []) next.rootBudgets[budget.id] = clone(budget);
    for (const id of changes.deletedTaskIds ?? []) delete next.tasks[id];
    this.state = next;
  }
}

/** Files in a task directory without task-state.json are not a state this store wrote; they are left as they are. */
function unknownTaskStorage(root: string): StorageSchemaError {
  return new StorageSchemaError(`${root} holds files but no task-state.json`);
}

function emptyState(): TaskStateDocument {
  return { tasks: {}, executions: {}, messages: {}, rootBudgets: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateState(state: TaskStateDocument): void {
  for (const [id, budget] of Object.entries(state.rootBudgets)) {
    if (
      budget.id !== id ||
      [
        budget.toolCalls,
        budget.subagents,
        budget.maxToolCalls,
        budget.maxSubagents,
        budget.maxChildDepth,
        budget.deadlineAt,
        budget.startedAt,
        budget.updatedAt,
      ].some((value) => !Number.isFinite(value) || value < 0) ||
      budget.toolCalls > budget.maxToolCalls ||
      budget.subagents > budget.maxSubagents
    ) {
      throw new AppError('STORAGE_CORRUPT', `Malformed root Task budget: ${id}.`);
    }
  }
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task.executionRequirements !== undefined) {
      TaskExecutionRequirementsSchema.parse(task.executionRequirements);
      if (task.executionRequired !== true)
        throw new AppError('STORAGE_CORRUPT', `Malformed constrained task without execution: ${id}.`);
      if (
        !Array.isArray(task.executionRequirements.requiredSkillIds) ||
        !Array.isArray(task.executionRequirements.independentOfTaskIds)
      )
        throw new AppError('STORAGE_CORRUPT', `Malformed canonical task requirements: ${id}.`);
    }
    if (
      task.id !== id ||
      typeof task.subject !== 'string' ||
      !Array.isArray(task.blockedBy) ||
      !Array.isArray(task.blocks) ||
      !Array.isArray(task.executionIds) ||
      !Array.isArray(task.completionRequirements) ||
      typeof task.revision !== 'number' ||
      typeof task.description !== 'string' ||
      typeof task.createdAt !== 'number' ||
      typeof task.updatedAt !== 'number' ||
      (task.creationTurnRef !== undefined &&
        (typeof task.creationTurnRef !== 'string' || !task.creationTurnRef.trim())) ||
      !['pending', 'in_progress', 'partial', 'blocked', 'completed', 'cancelled'].includes(task.status)
    ) {
      throw new AppError('STORAGE_CORRUPT', `Malformed canonical task record: ${id}.`);
    }
    if (task.parentTaskId && !state.tasks[task.parentTaskId])
      throw new AppError('STORAGE_CORRUPT', `Task ${id} references missing parent ${task.parentTaskId}.`);
    for (const dependency of task.blockedBy) {
      if (!state.tasks[dependency])
        throw new AppError('STORAGE_CORRUPT', `Task ${id} references missing dependency ${dependency}.`);
      if (!state.tasks[dependency]!.blocks.includes(id))
        throw new AppError('STORAGE_CORRUPT', `Task dependency links are not reciprocal: ${dependency} -> ${id}.`);
    }
    for (const blocked of task.blocks) {
      if (!state.tasks[blocked]?.blockedBy.includes(id))
        throw new AppError('STORAGE_CORRUPT', `Task dependency links are not reciprocal: ${id} -> ${blocked}.`);
    }
    for (const executionId of task.executionIds)
      if (!state.executions[executionId])
        throw new AppError('STORAGE_CORRUPT', `Task ${id} references missing execution ${executionId}.`);
    if (task.currentExecutionId && state.executions[task.currentExecutionId]?.taskId !== id)
      throw new AppError('STORAGE_CORRUPT', `Task ${id} references an invalid current execution.`);
  }
  for (const [id, execution] of Object.entries(state.executions)) {
    if (execution.preparation !== undefined) TaskExecutionPreparationSchema.parse(execution.preparation);
    if (execution.runtimeEpochs !== undefined) {
      if (!Array.isArray(execution.runtimeEpochs) || !execution.preparation)
        throw new AppError('STORAGE_CORRUPT', `Malformed runtime epochs: ${id}.`);
      let previous = execution.preparation.runtimeFingerprint;
      for (const epoch of execution.runtimeEpochs) {
        TaskRuntimeEpochSchema.parse(epoch);
        if (epoch.previousFingerprint !== previous || epoch.runtimeFingerprint === previous)
          throw new AppError('STORAGE_CORRUPT', `Broken runtime epoch chain: ${id}.`);
        previous = epoch.runtimeFingerprint;
      }
    }
    if (execution.independentSources !== undefined) {
      if (!Array.isArray(execution.independentSources))
        throw new AppError('STORAGE_CORRUPT', `Malformed independent source binding: ${id}.`);
      execution.independentSources.forEach((source) => TaskIndependentSourceSchema.parse(source));
    }
    const owner = state.tasks[execution.taskId];
    if (execution.id !== id || !owner || !owner.executionIds.includes(id) || !wellFormedExecution(execution)) {
      throw new AppError('STORAGE_CORRUPT', `Malformed canonical task execution: ${id}.`);
    }
    if (execution.rootBudgetId && !state.rootBudgets[execution.rootBudgetId]) {
      throw new AppError('STORAGE_CORRUPT', `Execution references missing root budget: ${id}.`);
    }
    const expectedDisposition =
      execution.status === 'completed'
        ? 'completed'
        : execution.status === 'partial'
          ? 'partial'
          : execution.status === 'cancelled'
            ? 'cancelled'
            : ['blocked', 'failed', 'interrupted'].includes(execution.status)
              ? 'blocked'
              : undefined;
    if (
      (expectedDisposition && execution.result?.disposition !== expectedDisposition) ||
      (!expectedDisposition && execution.result !== undefined)
    )
      throw new AppError('STORAGE_CORRUPT', `Execution status/result contradiction: ${id}.`);
    if (execution.result && Boolean(execution.result.resultRef) !== Boolean(execution.result.resultHash)) {
      throw new AppError('STORAGE_CORRUPT', `Execution result reference/hash contradiction: ${id}.`);
    }
  }
  for (const [executionId, messages] of Object.entries(state.messages)) {
    const execution = state.executions[executionId];
    if (!execution || !Array.isArray(messages))
      throw new AppError('STORAGE_CORRUPT', `Messages reference missing execution: ${executionId}.`);
    const sequences = new Set<number>();
    for (const message of messages) {
      if (
        message.executionId !== executionId ||
        message.taskId !== execution.taskId ||
        message.generation !== execution.generation ||
        message.id !== `${executionId}:${message.sequence}` ||
        !Number.isInteger(message.sequence) ||
        message.sequence < 1 ||
        !['progress', 'blocked', 'decision_required', 'result'].includes(message.kind) ||
        !['to_parent', 'to_child'].includes(message.direction) ||
        typeof message.body !== 'string' ||
        !message.body.trim() ||
        sequences.has(message.sequence)
      )
        throw new AppError('STORAGE_CORRUPT', `Malformed task execution message: ${message.id}.`);
      sequences.add(message.sequence);
    }
  }
}

/** The execution's own fields: counters, mode and its dispatch (present exactly on subagent executions), status and budget. */
function wellFormedExecution(execution: TaskExecutionRecord): boolean {
  return (
    Number.isInteger(execution.generation) &&
    execution.generation >= 1 &&
    Number.isInteger(execution.taskRevision) &&
    execution.taskRevision >= 1 &&
    isRecord(execution.budget) &&
    typeof execution.runtimeInstanceId === 'string' &&
    execution.runtimeInstanceId.trim() !== '' &&
    Number.isInteger(execution.childMessageAckSequence) &&
    execution.childMessageAckSequence >= 0 &&
    Number.isInteger(execution.parentMessageAckSequence) &&
    execution.parentMessageAckSequence >= 0 &&
    ['direct', 'subagent', 'handoff'].includes(execution.mode) &&
    (execution.mode === 'subagent') === (execution.dispatch !== undefined) &&
    (execution.dispatch === undefined || ['wait', 'background'].includes(execution.dispatch)) &&
    (TASK_EXECUTION_STATUSES as readonly string[]).includes(execution.status) &&
    validBudget(execution.budget)
  );
}

function validBudget(value: TaskExecutionRecord['budget']): boolean {
  const counters = [value.toolCalls, value.subagents, value.childDepth, value.startedAt];
  const limits = [value.maxToolCalls, value.maxSubagents, value.maxChildDepth, value.deadlineAt].filter(
    (entry): entry is number => entry !== undefined,
  );
  if ([...counters, ...limits].some((entry) => !Number.isFinite(entry) || entry < 0)) return false;
  return (
    (value.maxToolCalls === undefined || value.toolCalls <= value.maxToolCalls) &&
    (value.maxSubagents === undefined || value.subagents <= value.maxSubagents) &&
    (value.maxChildDepth === undefined || value.childDepth <= value.maxChildDepth)
  );
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
