import * as crypto from 'crypto';
import { AppError } from '@shared/errors/appError';
import { FileTaskStore, type TaskStore } from './TaskStore';
import { projectTaskItems } from './taskProjection';
import { announceTaskChange } from './taskChangeListeners';
import { describeDependencyWait, isPartialDelivery, taskDependencyWait } from './taskDependencies';
import { assertTaskExecutionCompletion, assertIndependentReviewResult } from './TaskExecutionRequirements';
import {
  describeUnresolvedEvidence,
  missingRequirementKeys,
  requiredOutputFills,
  unresolvedEvidenceOutputs,
} from './taskDeliverables';
import {
  appendUnique,
  collectDescendants,
  dedupeIds,
  isTerminalExecutionStatus,
  isTerminalTaskStatus,
} from './taskRegistryRules';
import type { CompletionRequirement } from '@shared/types/taskExecution';
import type {
  StartTaskExecutionOptions,
  TaskCompletionResult,
  TaskExecutionRecord,
  TaskRecord,
  TaskRootBudgetRecord,
} from './TaskContracts';

/** Task trees whose cancellation or recovery interruption is in progress in this process. */
export const CANCELLING_TASK_TREES = new Set<string>();
export const INVALID_RESULT_REFERENCE =
  'Task result reference validation failed: provide an accessible owning-session URI and exact hash for the result being reviewed. A supporting receipt is not the result unless it is the actual work product.';
class TaskCompletionUnavailable extends AppError {
  constructor(message: string) {
    super('TASK_EXECUTION_REQUIREMENTS', message.replace(/^TASK_EXECUTION_REQUIREMENTS:\s*/, ''));
  }
}
const reasonOf = (error: Error) => error.message.replace(/^TASK_EXECUTION_REQUIREMENTS:\s*/, '');
export const isCompletionUnavailable = (error: unknown): error is Error =>
  error instanceof TaskCompletionUnavailable ||
  (error instanceof Error && error.message.startsWith('TASK_EXECUTION_REQUIREMENTS:'));

export interface TaskRegistryOptions {
  /** The execution scope this registry writes for, when it is not the store's own scope (a delegated child). */
  changeOrigin?: string;
  onCancelExecution?: (execution: TaskExecutionRecord) => Promise<void>;
  validateResultRef?: (task: TaskRecord, result: TaskCompletionResult) => Promise<boolean>;
  /** Open Challenges against the investigation records this result cites; they keep the Task from completing. */
  openChallengesForResult?: (result: TaskCompletionResult) => Promise<Array<{ challengeId: string; followUp: string }>>;
  /** The record IDs an evidence output names that resolve to no current investigation record. */
  unresolvedEvidenceRecords?: TaskStore['unresolvedEvidenceRecords'];
}

/**
 * TaskRegistryCore — record access, dependency-graph integrity, ancestor state and completion
 * validation shared by every TaskRegistry mutation. Nothing here writes the store.
 */
export class TaskRegistryCore {
  protected readonly store: TaskStore;
  protected readonly options: TaskRegistryOptions;
  constructor(storeOrDir: TaskStore | string, options: TaskRegistryOptions = {}) {
    this.store = typeof storeOrDir === 'string' ? new FileTaskStore(storeOrDir) : storeOrDir;
    this.options = options;
  }

  /**
   * The host-resolved current result a reference names: the exact URI, or a record id or an older version of a result
   * that resolves to one current session result. `note` says when the reference was resolved to another URI; several
   * candidates or none are refused with what they are.
   */
  async resolveResultReference(ref: string): Promise<{ uri: string; hash: string; note?: string }> {
    const hash = await this.store.reviewArtifactHash?.(ref);
    if (hash) return { uri: ref, hash };
    const candidates = (await this.store.currentResultCandidates?.(ref)) ?? [];
    if (candidates.length === 1) {
      const uri = candidates[0]!;
      const currentHash = await this.store.reviewArtifactHash?.(uri);
      if (currentHash)
        return { uri, hash: currentHash, note: `resultRef ${ref} is not a current result URI; it resolved to ${uri}.` };
    }
    throw new AppError(
      'TASK_STATE_INVALID',
      candidates.length > 1
        ? `The result reference ${ref} names several current session results: ${candidates.join(', ')}. Settle with the exact session:// URI of the one this Task delivers.`
        : 'The result reference names no current session result. For an inline answer, omit resultRef and use result.outputs. For saved work or a source for independent review, supply the exact session:// URI of the saved result.',
    );
  }

  async getExecution(id: string): Promise<TaskExecutionRecord | null> {
    return this.store.loadExecution(id);
  }
  async getRootBudget(id: string): Promise<TaskRootBudgetRecord | null> {
    return this.store.loadRootBudget(id);
  }
  async listExecutions(taskId?: string): Promise<TaskExecutionRecord[]> {
    return this.store.listExecutions(taskId);
  }
  async getTask(id: string): Promise<TaskRecord | null> {
    return this.store.loadTask(id);
  }
  async listTasks(): Promise<TaskRecord[]> {
    return this.store.listTasks();
  }
  async readConsistentSnapshot(): Promise<{ tasks: TaskRecord[]; executions: TaskExecutionRecord[] }> {
    return this.store.withLock('state', async () => ({
      tasks: await this.currentTaskProjection(),
      executions: await this.store.listExecutions(),
    }));
  }
  /**
   * What the given reviewer read, across every settled review execution: one list per execution that settled
   * completed or partial while bound to its source Tasks. Whether a read still covers a record is decided by hash at
   * closing, so a later run of the source or of the review leaves earlier reads standing. Nothing counts until one of
   * those executions settled completed.
   */
  async independentReviewReads(profileId: string): Promise<Array<Array<{ uri: string; hash: string }>>> {
    const reviews = (await this.store.listExecutions()).filter(
      (execution) =>
        execution.mode === 'subagent' &&
        (execution.status === 'completed' || execution.status === 'partial') &&
        execution.preparation?.profileId === profileId &&
        execution.independentSources?.length,
    );
    if (!reviews.some((execution) => execution.status === 'completed')) return [];
    return reviews.flatMap((execution) =>
      execution.result?.reviewedArtifacts ? [execution.result.reviewedArtifacts] : [],
    );
  }
  /**
   * Each output the approved plan requires that no completed Task fills, with why: no current result carries the key,
   * every Task that returned it no longer holds as completed (a reviewed source changed since, say), or every evidence
   * value that does names a record that is not current.
   */
  async requiredOutputGaps(outputs: readonly CompletionRequirement[]): Promise<Array<{ key: string; reason: string }>> {
    const { tasks, executions } = await this.readConsistentSnapshot();
    const check = this.options.unresolvedEvidenceRecords ?? this.store.unresolvedEvidenceRecords;
    const gaps: Array<{ key: string; reason: string }> = [];
    for (const { requirement, fillers, stale } of requiredOutputFills(outputs, tasks, executions)) {
      const { key } = requirement;
      if (!fillers.length) {
        const reason = stale.length
          ? `every Task that returned it no longer holds as completed: ${stale.map((item) => `${item.taskId} (${item.reason})`).join('; ')}.`
          : `no completed Task returns ${JSON.stringify(key)} in its result.outputs.`;
        gaps.push({ key, reason });
        continue;
      }
      if (requirement.kind !== 'evidence' || !check) continue;
      const failures = [];
      for (const filler of fillers)
        failures.push(...(await unresolvedEvidenceOutputs([requirement], { [key]: filler.value }, check)));
      if (failures.length === fillers.length)
        gaps.push({ key, reason: `the evidence output ${failures.map(describeUnresolvedEvidence).join(' | ')}.` });
    }
    return gaps;
  }
  async canStart(id: string): Promise<boolean> {
    return (await this.dependencyBlockers(id)).length === 0;
  }
  /** Why each prerequisite of a Task keeps it from starting, named and explained; empty when it can start. */
  async dependencyBlockers(id: string): Promise<string[]> {
    const task = await this.store.loadTask(id);
    if (!task) return [`Task ${id} does not exist`];
    const blockers: string[] = [];
    for (const dependencyId of task.blockedBy) {
      const dependency = await this.store.loadTask(dependencyId);
      const proof = dependency?.currentExecutionId
        ? await this.store.loadExecution(dependency.currentExecutionId)
        : undefined;
      const wait = taskDependencyWait(dependencyId, dependency, proof);
      if (wait) {
        blockers.push(describeDependencyWait(wait, dependency));
        continue;
      }
      if (dependency && !isPartialDelivery(dependency, proof)) {
        try {
          await this.assertCanComplete(dependency, undefined, new Set([task.id]));
        } catch (error) {
          if (!isCompletionUnavailable(error)) throw error;
          blockers.push(`Task ${dependencyId} (${dependency.subject}): ${reasonOf(error)}`);
        }
      }
    }
    return blockers;
  }
  /** The refusal of a Task start or completion that its prerequisites do not allow, naming each and why. */
  async assertDependenciesCompleted(id: string): Promise<void> {
    const blockers = await this.dependencyBlockers(id);
    if (blockers.length)
      throw new AppError(
        'TASK_STATE_INVALID',
        `Task dependencies are not completed with verified results: ${blockers.join('; ')}.`,
      );
  }
  async getUnblockedTasks(completedId: string): Promise<TaskRecord[]> {
    const candidates = (await this.listTasks()).filter(
      (x) => x.status === 'pending' && x.blockedBy.includes(completedId),
    );
    const checks = await Promise.all(candidates.map((x) => this.canStart(x.id)));
    return candidates.filter((_x, index) => checks[index]);
  }
  /** Announces a committed write; called inside the store lock, so listeners see it before anything else. */
  protected async emitTaskChange(type: 'created' | 'updated', task: TaskRecord): Promise<void> {
    const scope = this.store.changeScope;
    if (!scope) return;
    await announceTaskChange({ scope, origin: this.options.changeOrigin ?? scope, type, task }, async () =>
      projectTaskItems(await this.currentTaskProjection(), await this.store.listExecutions()),
    );
  }
  protected async assertCancelledContinuation(task: TaskRecord, options: StartTaskExecutionOptions): Promise<void> {
    if (task.status !== 'cancelled' || options.mode !== 'direct' || options.parentExecutionId) {
      throw new AppError('TASK_STATE_INVALID', 'Only the owning direct turn can explicitly resume a cancelled Task.');
    }
    const current = task.currentExecutionId ? await this.store.loadExecution(task.currentExecutionId) : null;
    const priorTurn = current?.frozenPlanRef ?? task.creationTurnRef;
    if (!priorTurn?.trim() || !options.frozenPlanRef?.trim() || priorTurn.trim() === options.frozenPlanRef.trim()) {
      throw new AppError(
        'TASK_STATE_INVALID',
        'Cancelled Task continuation requires a later turn with a frozen execution identity.',
      );
    }
    const tree = [task, ...collectDescendants(task.id, await this.store.listTasks())];
    for (const member of tree) {
      if (
        CANCELLING_TASK_TREES.has(member.id) ||
        (await this.store.listExecutions(member.id)).some((execution) => !isTerminalExecutionStatus(execution.status))
      ) {
        throw new AppError(
          'TASK_STATE_INVALID',
          'Cancelled Task continuation must wait for every owned producer to join.',
        );
      }
    }
  }
  /**
   * Whether the Task's completion holds. `checked` shares results within one projection, where the store does not
   * change: a Task many others depend on is checked once instead of once per dependent.
   */
  protected async assertCanComplete(
    task: TaskRecord,
    result?: TaskCompletionResult,
    visiting = new Set<string>(),
    checked?: Map<string, Promise<void>>,
  ): Promise<void> {
    if (visiting.has(task.id))
      throw new TaskCompletionUnavailable('TASK_EXECUTION_REQUIREMENTS: cyclic Task completion dependency.');
    if (result || !checked) return this.checkCompletion(task, result, visiting, checked);
    const known = checked.get(task.id);
    if (known) return known;
    const pending = this.checkCompletion(task, undefined, visiting, checked);
    checked.set(task.id, pending);
    return pending;
  }
  private async checkCompletion(
    task: TaskRecord,
    result: TaskCompletionResult | undefined,
    visiting: Set<string>,
    checked: Map<string, Promise<void>> | undefined,
  ): Promise<void> {
    visiting.add(task.id);
    try {
      if (!task.executionRequired) {
        await this.assertCompletionClosure(task, visiting, checked);
        return;
      }
      if (!task.currentExecutionId)
        throw new TaskCompletionUnavailable('Executable task cannot complete without an execution.');
      const execution = await this.requireExecution(task.currentExecutionId);
      if (!isTerminalExecutionStatus(execution.status))
        throw new TaskCompletionUnavailable('Task execution has not settled.');
      if (
        execution.taskRevision !== task.revision ||
        execution.status !== 'completed' ||
        execution.result?.disposition !== 'completed'
      ) {
        throw new TaskCompletionUnavailable(
          'Task completion requires a completed execution result for the current task revision.',
        );
      }
      if (result && JSON.stringify(result) !== JSON.stringify(execution.result))
        throw new TaskCompletionUnavailable(
          'Task completion result cannot replace the execution owner result; start another execution of this Task and settle it with the new result.',
        );
      const effective = execution.result;
      await assertTaskExecutionCompletion(task, execution, this.store);
      await assertIndependentReviewResult(task, effective, this.store);
      const missing = missingRequirementKeys(task.completionRequirements, effective.outputs);
      if (missing.length)
        throw new TaskCompletionUnavailable(`Task result is missing requirements: ${missing.join(', ')}`);
      await this.assertCompletionClosure(task, visiting, checked);
      const validateResultRef = this.options.validateResultRef ?? this.store.validateResultRef;
      if (validateResultRef && !(await validateResultRef(task, effective)))
        throw new TaskCompletionUnavailable(INVALID_RESULT_REFERENCE);
    } finally {
      visiting.delete(task.id);
    }
  }
  /**
   * A Task completes only while no open Challenge disputes what its result cites (design 5.7: a review that found a gap
   * does not leave the parent free to treat it as settled). Checked when the Task becomes completed, never afterwards:
   * a source settled before its review stays completed, and the Challenges the review opens become follow-up work.
   * The review itself is complete when it has checked its scope, open Challenges included. A Task that an independent
   * review Task checks settles as well: that review re-checks the new result and settles the Challenges against it,
   * and the Challenges stay open on the record until it does.
   */
  protected async assertResultUnchallenged(task: TaskRecord, result?: TaskCompletionResult): Promise<void> {
    const check = this.options.openChallengesForResult ?? this.store.openChallengesForResult;
    if (!check || task.status === 'completed' || task.executionRequirements?.independentOfTaskIds.length) return;
    if (
      (await this.store.listTasks()).some((other) =>
        other.executionRequirements?.independentOfTaskIds.includes(task.id),
      )
    )
      return;
    const effective = await this.effectiveResult(task, result);
    if (!effective) return;
    const open = await check(effective);
    if (!open.length) return;
    throw new TaskCompletionUnavailable(
      `Open Challenges dispute what this Task's result cites: ${open.map((item) => `${item.challengeId} (${item.followUp})`).join('; ')}. An independent review settles them: narrow or support the Claim, then dispatch the review Task again with the new version in inputArtifactRefs. Until then settle this Task partial with the open Challenges as missing requirements.`,
    );
  }
  private async effectiveResult(task: TaskRecord, result?: TaskCompletionResult) {
    return (
      result ??
      (task.currentExecutionId ? (await this.store.loadExecution(task.currentExecutionId))?.result : undefined)
    );
  }
  /**
   * Each evidence deliverable names current investigation records. Checked when the Task becomes completed, like its
   * Challenges: a record revised afterwards does not reopen settled work.
   */
  protected async assertEvidenceOutputs(task: TaskRecord, result?: TaskCompletionResult): Promise<void> {
    const check = this.options.unresolvedEvidenceRecords ?? this.store.unresolvedEvidenceRecords;
    if (!check || task.status === 'completed') return;
    const effective = await this.effectiveResult(task, result);
    if (!effective) return;
    const failures = await unresolvedEvidenceOutputs(task.completionRequirements, effective.outputs, check);
    if (!failures.length) return;
    throw new AppError(
      'TASK_EXECUTION_REQUIREMENTS',
      `Evidence deliverables must name current investigation records: ${failures.map(describeUnresolvedEvidence).join(' | ')}. Write or cite the Claim, Evidence or Experiment that supports each one and return its ID, or settle the Task partial with the deliverable as a missing requirement.`,
    );
  }
  protected async assertCompletionClosure(
    task: TaskRecord,
    visiting = new Set([task.id]),
    checked?: Map<string, Promise<void>>,
  ): Promise<void> {
    for (const id of task.blockedBy) {
      const dependency = await this.store.loadTask(id);
      const proof = dependency?.currentExecutionId
        ? await this.store.loadExecution(dependency.currentExecutionId)
        : undefined;
      const wait = taskDependencyWait(id, dependency, proof);
      if (wait)
        throw new TaskCompletionUnavailable(
          `Task dependencies are not completed with verified results: ${describeDependencyWait(wait, dependency)}.${dependency?.status === 'cancelled' ? ' If it is no longer needed, drop the edge with task_update removeBlockedBy.' : ''}`,
        );
      if (dependency && !isPartialDelivery(dependency, proof))
        await this.assertCanComplete(dependency, undefined, visiting, checked);
    }
    const children = (await this.store.listTasks()).filter((candidate) => candidate.parentTaskId === task.id);
    const unresolved = children.filter((child) => child.status !== 'completed' && child.status !== 'cancelled');
    if (unresolved.length)
      throw new TaskCompletionUnavailable(
        `Task has unresolved child tasks: ${unresolved.map((child) => child.id).join(', ')}`,
      );
    // A cancelled child was dropped on purpose; it neither completes nor blocks its parent.
    const kept = children.filter((child) => child.status !== 'cancelled');
    const incomplete = kept.filter((child) => child.disposition !== 'completed');
    if (incomplete.length) {
      throw new TaskCompletionUnavailable(
        `Parent task with partial or blocked child work cannot be completed: ${incomplete.map((child) => `${child.id} (${child.status})`).join(', ')}.`,
      );
    }
    for (const child of kept) await this.assertCanComplete(child, undefined, visiting, checked);
  }
  protected async currentTaskProjection(): Promise<TaskRecord[]> {
    const checked = new Map<string, Promise<void>>();
    return Promise.all((await this.store.listTasks()).map((task) => this.projectCurrent(task, checked)));
  }
  /** One Task as the surfaces show it: a completed Task whose completion no longer holds reads as blocked. */
  async getProjectedTask(id: string): Promise<TaskRecord | null> {
    const task = await this.store.loadTask(id);
    return task ? this.projectCurrent(task) : null;
  }
  private async projectCurrent(task: TaskRecord, checked?: Map<string, Promise<void>>): Promise<TaskRecord> {
    if (task.status !== 'completed') return task;
    try {
      await this.assertCanComplete(task, undefined, new Set(), checked);
      return task;
    } catch (error) {
      if (!isCompletionUnavailable(error)) throw error;
      return {
        ...task,
        status: 'blocked' as const,
        statusReason: `Completion requires revalidation: ${error.message}`,
      };
    }
  }
  protected assertCurrent(task: TaskRecord, execution: TaskExecutionRecord, generation: number): void {
    if (
      execution.generation !== generation ||
      task.currentExecutionId !== execution.id ||
      execution.taskRevision !== task.revision
    )
      throw new AppError('TASK_STATE_INVALID', 'Stale task execution generation or revision.');
  }
  protected async updateLinks(
    task: TaskRecord,
    updates: { addBlockedBy?: string[]; addBlocks?: string[]; removeBlockedBy?: string[] },
  ): Promise<TaskRecord[]> {
    const changed = new Map<string, TaskRecord>();
    for (const id of dedupeIds(updates.removeBlockedBy ?? [])) {
      if (!task.blockedBy.includes(id))
        throw new AppError(
          'TASK_STATE_INVALID',
          `Task ${task.id} is not blocked by ${id}; its blockedBy is ${task.blockedBy.length ? task.blockedBy.join(', ') : 'empty'}.`,
        );
      task.blockedBy = task.blockedBy.filter((entry) => entry !== id);
      const upstream = await this.store.loadTask(id);
      if (upstream?.blocks.includes(task.id)) {
        upstream.blocks = upstream.blocks.filter((entry) => entry !== task.id);
        upstream.updatedAt = Date.now();
        changed.set(upstream.id, upstream);
      }
    }
    const dependencies = dedupeIds(updates.addBlockedBy ?? []);
    await this.assertDependenciesExist(dependencies);
    await this.assertNoDependencyCycle(task.id, dependencies);
    for (const id of appendUnique(task.blockedBy, dependencies)) {
      const upstream = await this.requireTask(id);
      if (!upstream.blocks.includes(task.id)) {
        upstream.blocks.push(task.id);
        upstream.updatedAt = Date.now();
        changed.set(upstream.id, upstream);
      }
    }
    for (const id of dedupeIds(updates.addBlocks ?? [])) {
      await this.assertDependenciesExist([id]);
      await this.assertNoDependencyCycle(id, [task.id]);
      const downstream = await this.requireTask(id);
      if (isTerminalTaskStatus(downstream.status))
        throw new AppError('TASK_STATE_INVALID', `Cannot revise dependency graph for terminal task: ${downstream.id}`);
      if (downstream.currentExecutionId) {
        const active = await this.store.loadExecution(downstream.currentExecutionId);
        if (active && !isTerminalExecutionStatus(active.status))
          throw new AppError('TASK_STATE_INVALID', `Cannot revise dependency graph for active task: ${downstream.id}`);
      }
      if (appendUnique(task.blocks, [id]).length && !downstream.blockedBy.includes(task.id)) {
        downstream.blockedBy.push(task.id);
        downstream.revision += 1;
        downstream.updatedAt = Date.now();
        changed.set(downstream.id, downstream);
      }
    }
    return [...changed.values()];
  }
  protected async assertDependenciesExist(ids: string[]): Promise<void> {
    for (const id of ids)
      if (!(await this.store.loadTask(id))) throw new AppError('TASK_NOT_FOUND', `Task dependency not found: ${id}`);
  }
  protected async assertNoDependencyCycle(taskId: string, dependencies: string[]): Promise<void> {
    for (const dependency of dependencies) {
      if (dependency === taskId) throw new AppError('TASK_STATE_INVALID', 'Task cannot depend on itself.');
      if (await this.dependsOn(dependency, taskId))
        throw new AppError('TASK_STATE_INVALID', 'Task dependency cycle detected.');
    }
  }
  protected async dependsOn(from: string, target: string): Promise<boolean> {
    const seen = new Set<string>();
    const pending = [from];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === target) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const task = await this.store.loadTask(id);
      pending.push(...(task?.blockedBy ?? []));
    }
    return false;
  }
  protected async requireTask(id: string): Promise<TaskRecord> {
    const task = await this.store.loadTask(id);
    if (!task) throw new AppError('TASK_NOT_FOUND', `Task not found: ${id}`);
    return task;
  }
  protected async requireExecution(id: string): Promise<TaskExecutionRecord> {
    const value = await this.store.loadExecution(id);
    if (!value) throw new AppError('TASK_NOT_FOUND', `Task execution not found: ${id}`);
    return value;
  }
  protected async hasCancellingAncestor(taskId: string): Promise<boolean> {
    let current: string | undefined = taskId;
    while (current) {
      if (CANCELLING_TASK_TREES.has(current)) return true;
      current = (await this.store.loadTask(current))?.parentTaskId;
    }
    return false;
  }
  protected async hasUnavailableAncestor(taskId: string, allowCompleted = false): Promise<boolean> {
    let current: string | undefined = taskId;
    while (current) {
      const task = await this.store.loadTask(current);
      if (
        !task ||
        task.status === 'cancelled' ||
        (task.status === 'completed' && !allowCompleted) ||
        CANCELLING_TASK_TREES.has(current)
      )
        return true;
      if (task.currentExecutionId && (await this.store.loadExecution(task.currentExecutionId))?.status === 'cancelling')
        return true;
      current = task.parentTaskId;
    }
    return false;
  }
  protected id(prefix: string, now: number): string {
    return `${prefix}_${now}_${crypto.randomBytes(4).toString('hex')}`;
  }
}
