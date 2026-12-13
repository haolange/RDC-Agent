import { TaskExecutionPreparationSchema, type TaskExecutionPreparation } from '@shared/types/taskExecution';
import { AppError } from '@shared/errors/appError';
import { TaskExecutionRequirementsSchema } from '@shared/types/taskExecution';
import type { TaskIndependentSource } from './taskExecutionSchemas';
import type { StartTaskExecutionOptions, TaskCompletionResult, TaskExecutionRecord, TaskRecord } from './TaskContracts';
import type { TaskStore } from './TaskStore';

const denied = (message: string): never => {
  throw new AppError('TASK_EXECUTION_REQUIREMENTS', message);
};

export async function assertTaskExecutionStart(
  task: TaskRecord,
  options: StartTaskExecutionOptions,
  store: TaskStore,
): Promise<void> {
  const requirement = task.executionRequirements;
  if (!requirement) return;
  TaskExecutionRequirementsSchema.parse(requirement);
  if (requirement.mode !== options.mode) denied(`Task requires ${requirement.mode}; requested ${options.mode}.`);
  if (
    requirement.profileId &&
    requirement.profileId !== (options.preparation?.profileId ?? options.requestedProfileId)
  ) {
    const requested = options.preparation?.profileId ?? options.requestedProfileId ?? 'unspecified';
    const correction =
      options.mode === 'subagent'
        ? ` Set subagent.profile to ${requirement.profileId} and retry this same Task if authorized; preserve its existing limits and consumption.`
        : '';
    denied(`Task requires profile ${requirement.profileId}; requested ${requested}.${correction}`);
  }
  const skills =
    options.mode === 'direct'
      ? (options.preparation?.skills.map((item) => item.id) ?? [])
      : (options.requiredSkillIds ?? []);
  if (requirement.requiredSkillIds.some((id) => !skills.includes(id)))
    denied('Required methods are missing from the requested execution.');
  await assertIndependentSourceTasks(task.id, requirement.independentOfTaskIds, store);
  if (options.preparation) await assertTaskExecutionPreparation(task, options.mode, options.preparation, store);
}

/** Each source of an independent review is an existing Task other than the reviewing one; the refusal names the id. */
export async function assertIndependentSourceTasks(
  taskId: string,
  sourceIds: readonly string[],
  store: TaskStore,
): Promise<void> {
  for (const id of sourceIds) {
    if (id === taskId)
      denied(`Independent source Task ${id} is the reviewing Task itself; name the Task being reviewed.`);
    if (!(await store.loadTask(id)))
      denied(
        `Independent source Task ${id} does not exist; name the id task_create returned for the Task being reviewed.`,
      );
  }
}

/**
 * The preparation proves the required profile, model, methods and isolation, and that the reviewer was granted each
 * source result it is bound to: the sources current when it was prepared, or at completion the ones it was bound to,
 * so a source that runs again later leaves a settled review as it was.
 */
export async function assertTaskExecutionPreparation(
  task: TaskRecord,
  mode: TaskExecutionRecord['mode'],
  input: TaskExecutionPreparation,
  store: TaskStore,
  boundSources?: readonly TaskIndependentSource[],
): Promise<void> {
  const preparation = TaskExecutionPreparationSchema.parse(input);
  const requirement = task.executionRequirements;
  if (!requirement) return;
  if (mode !== requirement.mode) denied('Prepared execution mode differs from the Task.');
  if (
    requirement.profileId &&
    (preparation.profileId !== requirement.profileId ||
      !preparation.profileSourceHash ||
      !preparation.profileSource ||
      !preparation.providerId ||
      !preparation.modelId ||
      !preparation.reasoningLevel ||
      preparation.reasoningLevel === 'unknown')
  ) {
    denied('Prepared execution does not prove the required profile and model configuration.');
  }
  if (requirement.requiredSkillIds.some((id) => !preparation.skills.some((skill) => skill.id === id))) {
    denied('Required methods were not actually preloaded.');
  }
  if (mode === 'subagent' && (!preparation.capsuleHash || preparation.selectedTurnCount !== 0)) {
    denied('Delegation requires a prepared isolated Capsule without parent transcript.');
  }
  if (requirement.independentOfTaskIds.length && preparation.requestsDomainCapability) {
    denied('Independent review cannot inherit a live domain capability.');
  }
  const sources = boundSources ?? (await readIndependentTaskSources(task, store));
  for (const source of sources) {
    const execution = await store.loadExecution(source.executionId);
    if (!execution?.preparation || execution.preparation.sessionId === preparation.sessionId) {
      denied('Independence requires a different actually prepared execution from the generating Task.');
    }
    if (
      !preparation.inputArtifacts.some(
        (artifact) => artifact.uri === source.resultRef && artifact.hash === source.resultHash,
      )
    ) {
      denied('Independent review requires the authorized source result and its exact content hash.');
    }
  }
}

export async function assertTaskExecutionCompletion(
  task: TaskRecord,
  execution: TaskExecutionRecord,
  store: TaskStore,
): Promise<void> {
  for (const epoch of execution.runtimeEpochs ?? []) {
    if (
      !execution.preparation ||
      !store.verifyRuntimeEpoch ||
      !(await store.verifyRuntimeEpoch(epoch, execution.preparation))
    ) {
      denied('Runtime identity transition lacks its signed owning-turn receipt.');
    }
  }
  if (!task.executionRequirements) return;
  if (execution.mode !== task.executionRequirements.mode)
    denied('Completion mode differs from the required execution.');
  if (task.executionRequirements.independentOfTaskIds.length && !execution.independentSources?.length)
    denied('Independent review completion is missing the source results it was bound to.');
  if (
    execution.mode === 'subagent' ||
    task.executionRequirements.requiredSkillIds.length ||
    task.executionRequirements.profileId
  ) {
    if (!execution.preparation) denied('Completion is missing runtime preparation proof.');
    await assertTaskExecutionPreparation(
      task,
      execution.mode,
      execution.preparation!,
      store,
      execution.independentSources ?? [],
    );
  }
}

export async function readIndependentTaskSources(task: TaskRecord, store: TaskStore): Promise<TaskIndependentSource[]> {
  const sources: TaskIndependentSource[] = [];
  for (const taskId of task.executionRequirements?.independentOfTaskIds ?? []) {
    const source = await store.loadTask(taskId);
    const execution = source?.currentExecutionId ? await store.loadExecution(source.currentExecutionId) : null;
    if (!source || !execution?.preparation) denied('Independent source execution is missing or unprepared.');
    if (
      !['completed', 'partial'].includes(execution!.status) ||
      !execution!.settledAt ||
      !execution!.result?.resultRef ||
      !execution!.result.resultHash
    ) {
      denied('Independent source must be settled with a versioned result reference and hash.');
    }
    const resultRef = execution!.result!.resultRef!;
    const resultHash = execution!.result!.resultHash!;
    if (!(await isCurrentReviewArtifact(store, resultRef, resultHash))) {
      denied('Independent source result is unavailable, changed or no longer current.');
    }
    sources.push({
      taskId,
      executionId: execution!.id,
      generation: execution!.generation,
      taskRevision: source!.revision,
      resultRef,
      resultHash,
    });
  }
  return sources;
}

/** A review source must be usable before its execution becomes immutable. */
export async function assertIndependentReviewResult(
  task: TaskRecord,
  result: TaskCompletionResult,
  store: TaskStore,
): Promise<void> {
  const dependedOn = (await store.listTasks()).some((candidate) =>
    candidate.executionRequirements?.independentOfTaskIds.includes(task.id),
  );
  if (!dependedOn) return;
  if (!result.resultRef || !result.resultHash)
    denied('A Task used by independent review requires resultRef and resultHash in its execution result.');
  if (!(await isCurrentReviewArtifact(store, result.resultRef!, result.resultHash!))) {
    denied('The independent review result reference is unavailable, changed or cannot be verified.');
  }
}

async function isCurrentReviewArtifact(store: TaskStore, uri: string, hash: string): Promise<boolean> {
  return Boolean(store.reviewArtifactHash) && (await store.reviewArtifactHash!(uri)) === hash;
}

/**
 * A completed review Task runs again only when the delegation brings something it has not covered: a record, version or
 * source result none of its executions was granted or read, or a Challenge to settle. With nothing new its result
 * stands, and the refusal says so.
 */
export async function reviewReexecutionGap(
  task: TaskRecord,
  options: StartTaskExecutionOptions,
  store: TaskStore,
): Promise<string | null> {
  if (task.status !== 'completed' || !task.executionRequirements?.independentOfTaskIds.length) return null;
  if (options.requestedChallengeRefs?.length) return null;
  const covered = new Set<string>();
  for (const execution of await store.listExecutions(task.id)) {
    for (const artifact of execution.preparation?.inputArtifacts ?? []) covered.add(artifact.uri);
    for (const artifact of execution.result?.reviewedArtifacts ?? []) covered.add(artifact.uri);
  }
  if (options.requestedInputArtifactRefs?.some((uri) => !covered.has(uri))) return null;
  return `review Task ${task.id} already covered every reference in this delegation and no Challenge was named for it to settle, so its result stands. To review a changed record, put its current URI in inputArtifactRefs; the closing check names the records it still needs.`;
}
