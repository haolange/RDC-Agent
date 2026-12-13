import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { TaskExecutionPreparationSchema, type TaskExecutionPreparation } from '@shared/types/taskExecution';
import { TaskExecutionRequirementsSchema } from '@shared/types/taskExecution';
import { TaskRegistry } from './TaskRegistry';
import { FileTaskStore } from './TaskStore';
import { createTaskTools } from './TaskTools';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));
async function fixture(
  artifactHash: (uri: string) => Promise<string | null> = async (uri) => KNOWN_ARTIFACTS.get(uri) ?? null,
  verifyEpoch: NonNullable<FileTaskStore['verifyRuntimeEpoch']> = async () => true,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'task-requirements-'));
  roots.push(root);
  const store = new FileTaskStore(root, {
    reviewArtifactHash: artifactHash,
    verifyRuntimeEpoch: verifyEpoch,
  });
  return { store, registry: new TaskRegistry(store) };
}
function preparation(sessionId = 'child'): TaskExecutionPreparation {
  return {
    sessionId,
    turnId: 'turn',
    runtimeFingerprint: 'a'.repeat(24),
    capsuleHash: 'b'.repeat(64),
    skills: [{ id: 'analysis-method', hash: 'c'.repeat(64) }],
    inputArtifacts: [],
    selectedTurnCount: 0,
    requestsDomainCapability: false,
  };
}
const delegated = { mode: 'subagent' as const, requiredSkillIds: ['analysis-method'], independentOfTaskIds: [] };
const result = {
  disposition: 'completed' as const,
  summary: 'Delivered current material analysis.',
  outputs: { analysis: 'Bounded conclusion, counterevidence and limitations.' },
};
const sourceArtifact = { uri: 'session://tool-outputs/findings.json', hash: 'd'.repeat(64) };
const KNOWN_ARTIFACTS = new Map([[sourceArtifact.uri, sourceArtifact.hash]]);
const sourceResult = { ...result, resultRef: sourceArtifact.uri, resultHash: sourceArtifact.hash };
const reviewPreparation = (sessionId = 'reviewer') => ({ ...preparation(sessionId), inputArtifacts: [sourceArtifact] });

/** A review's answer under the output key the plan contract owes. */
const reviewResult = { ...result, outputs: { review: 'The findings hold under the checked conditions.' } };

/** The closing check of the contract output a review fills: its gap, thrown as the refusal it becomes. */
async function reviewOutputFilled(registry: TaskRegistry): Promise<void> {
  const [gap] = await registry.requiredOutputGaps([{ key: 'review', kind: 'text' }]);
  if (gap) throw new Error(gap.reason);
}

it('does not settle a review source until its exact result artifact is verifiable', async () => {
  const { registry } = await fixture(async (uri) => (uri === sourceArtifact.uri ? sourceArtifact.hash : null));
  const source = await registry.createTask('Generate findings');
  const review = await registry.createTask('Independent review', {
    blockedBy: [source.id],
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const execution = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await expect(
    registry.settleExecution(execution.id, { expectedGeneration: 1, status: 'completed', result }),
  ).rejects.toThrow('requires resultRef and resultHash');
  await expect(
    registry.settleExecution(execution.id, {
      expectedGeneration: 1,
      status: 'completed',
      result: { ...sourceResult, resultHash: 'e'.repeat(64) },
    }),
  ).rejects.toThrow('cannot be verified');
  expect(await registry.getExecution(execution.id)).toMatchObject({ status: 'running', generation: 1 });
  expect(await registry.canStart(review.id)).toBe(false);
  await registry.settleExecution(execution.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  expect(await registry.canStart(review.id)).toBe(true);
  const reviewer = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(reviewer.id, 1, reviewPreparation());
  expect((await registry.getExecution(reviewer.id))?.independentSources?.[0]).toMatchObject({
    executionId: execution.id,
    resultRef: sourceArtifact.uri,
    resultHash: sourceArtifact.hash,
  });
});

it('reexecutes a completed source lacking a structured result after a review is added', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Generate findings');
  const first = await registry.startExecution(source.id, {
    mode: 'direct',
    preparation: preparation('parent'),
    budget: { toolCalls: 2, maxToolCalls: 8 },
  });
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result });
  const review = await registry.createTask('Independent review', {
    blockedBy: [source.id],
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  expect(await registry.canStart(review.id)).toBe(false);
  await expect(registry.updateTask(source.id, { status: 'completed', result: sourceResult })).rejects.toThrow(
    'start another execution of this Task',
  );
  const projected = await registry.readConsistentSnapshot();
  expect(projected.tasks.find((item) => item.id === source.id)?.status).toBe('blocked');
  const second = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  expect(second).toMatchObject({ generation: 2, budget: { toolCalls: 0, maxToolCalls: 8 } });
  await registry.settleExecution(second.id, { expectedGeneration: 2, status: 'completed', result: sourceResult });
  expect((await registry.getExecution(first.id))?.result).toEqual(result);
  expect(await registry.canStart(review.id)).toBe(true);
});

it('distinguishes the runtime fingerprint from full artifact and method hashes', () => {
  expect(TaskExecutionPreparationSchema.parse(preparation()).runtimeFingerprint).toHaveLength(24);
  expect(() =>
    TaskExecutionPreparationSchema.parse({ ...preparation(), runtimeFingerprint: 'a'.repeat(64) }),
  ).toThrow();
  expect(() => TaskExecutionPreparationSchema.parse({ ...preparation(), capsuleHash: 'b'.repeat(24) })).toThrow();
  expect(() =>
    TaskExecutionPreparationSchema.parse({ ...preparation(), skills: [{ id: 'method', hash: 'c'.repeat(24) }] }),
  ).toThrow();
});

it('appends signed runtime epochs to current direct work without rewriting preparation or budget', async () => {
  let authentic = true;
  const { registry } = await fixture(undefined, async () => authentic);
  const task = await registry.createTask('Compare captures');
  const run = await registry.startExecution(task.id, {
    mode: 'direct',
    preparation: preparation('owner'),
    frozenPlanRef: 'turn:turn:generation:4',
    budget: { toolCalls: 3, maxToolCalls: 8 },
  });
  const epoch = {
    previousFingerprint: 'a'.repeat(24),
    runtimeFingerprint: 'b'.repeat(24),
    receipt: { uri: 'session://tool-outputs/transition.json', expectedHash: `sha256:${'c'.repeat(64)}` },
    recordedAt: 10,
  };
  expect(await registry.appendRuntimeEpochForTurn('turn', 4, epoch)).toBe(1);
  expect(await registry.appendRuntimeEpochForTurn('turn', 4, epoch)).toBe(0);
  expect(await registry.getExecution(run.id)).toMatchObject({
    preparation: preparation('owner'),
    runtimeEpochs: [epoch],
    budget: { toolCalls: 3, maxToolCalls: 8 },
  });
  await expect(
    registry.appendRuntimeEpochForTurn('turn', 4, { ...epoch, runtimeFingerprint: 'd'.repeat(24) }),
  ).rejects.toThrow('invalid or unsigned');
  authentic = false;
  await expect(
    registry.settleExecution(run.id, { expectedGeneration: 1, status: 'completed', result }),
  ).rejects.toThrow('signed owning-turn receipt');
  authentic = true;
  await registry.settleExecution(run.id, { expectedGeneration: 1, status: 'completed', result });
});

it('requires actual preloading and runtime proof before delegated completion', async () => {
  const { registry } = await fixture();
  const task = await registry.createTask('Analyze material', {
    executionRequirements: delegated,
    completionRequirements: [{ key: 'analysis', kind: 'text' }],
  });
  await expect(registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' })).rejects.toThrow(
    'Required methods',
  );
  const execution = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await expect(
    registry.settleExecution(execution.id, { expectedGeneration: execution.generation, status: 'completed', result }),
  ).rejects.toThrow('preparation proof');
  await registry.updateTask(task.id, { metadata: { preparation: preparation(), mode: 'subagent' } });
  await expect(
    registry.bindExecutionPreparation(execution.id, execution.generation, { ...preparation(), skills: [] }),
  ).rejects.toThrow('actually preloaded');
  await registry.bindExecutionPreparation(execution.id, execution.generation, preparation());
  await registry.settleExecution(execution.id, {
    expectedGeneration: execution.generation,
    status: 'completed',
    result,
  });
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'completed' });
});

it('binds a Task to the actual prepared Agent and its model provenance', async () => {
  const { registry } = await fixture();
  const task = await registry.createTask('Review', { executionRequirements: { ...delegated, profileId: 'verifier' } });
  await expect(
    registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      requiredSkillIds: ['analysis-method'],
      requestedProfileId: 'investigator',
    }),
  ).rejects.toThrow(
    'requires profile verifier; requested investigator. Set subagent.profile to verifier and retry this same Task',
  );
  const execution = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
    requestedProfileId: 'verifier',
  });
  await expect(registry.bindExecutionPreparation(execution.id, execution.generation, preparation())).rejects.toThrow(
    'does not prove',
  );
  const prepared = {
    ...preparation(),
    profileId: 'verifier',
    profileSourceHash: 'c'.repeat(64),
    providerId: 'provider',
    modelId: 'model',
    reasoningLevel: 'high',
    profileSource: { scope: 'user', path: '/user/agents/verifier.agent.md' },
  } as const;
  await expect(
    registry.bindExecutionPreparation(execution.id, execution.generation, { ...prepared, profileSource: undefined }),
  ).rejects.toThrow('does not prove');
  await expect(
    registry.bindExecutionPreparation(execution.id, execution.generation, { ...prepared, reasoningLevel: 'unknown' }),
  ).rejects.toThrow('does not prove');
  await registry.bindExecutionPreparation(execution.id, execution.generation, prepared);
});

it('checks independent context, source execution and absence of inherited domain capabilities', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Generate findings');
  const sourceExecution = await registry.startExecution(source.id, {
    mode: 'direct',
    preparation: preparation('parent'),
  });
  await registry.settleExecution(sourceExecution.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: sourceResult,
  });
  const review = await registry.createTask('Independent review', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const execution = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  for (const input of [
    preparation('parent'),
    { ...preparation(), selectedTurnCount: 1 },
    { ...preparation(), selectedTurnCount: null },
    { ...preparation(), requestsDomainCapability: true },
  ]) {
    await expect(registry.bindExecutionPreparation(execution.id, 1, input)).rejects.toThrow(
      'TASK_EXECUTION_REQUIREMENTS',
    );
  }
  await expect(registry.bindExecutionPreparation(execution.id, 1, preparation('reviewer'))).rejects.toThrow(
    'authorized source result',
  );
  await registry.bindExecutionPreparation(execution.id, 1, reviewPreparation());
  await expect(
    registry.bindExecutionPreparation(execution.id, 1, reviewPreparation('another-reviewer')),
  ).rejects.toThrow('immutable');
  await registry.settleExecution(execution.id, { expectedGeneration: 1, status: 'completed', result });
});

it('does not use unknown historical source preparation as independence proof', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Old findings');
  const sourceExecution = await registry.startExecution(source.id, { mode: 'direct' });
  await registry.settleExecution(sourceExecution.id, { expectedGeneration: 1, status: 'completed', result });
  const review = await registry.createTask('Review old findings', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const execution = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await expect(registry.bindExecutionPreparation(execution.id, 1, preparation())).rejects.toThrow('unprepared');
});

it('binds independent review to the source snapshot it was prepared against, so a later source run leaves it settled', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Generate findings');
  const first = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  const review = await registry.createTask('Independent review', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const execution = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await expect(registry.bindExecutionPreparation(execution.id, 1, reviewPreparation())).rejects.toThrow('settled');
  await registry.settleExecution(first.id, {
    expectedGeneration: 1,
    status: 'partial',
    result: { ...sourceResult, disposition: 'partial' },
  });
  await registry.bindExecutionPreparation(execution.id, 1, reviewPreparation());
  expect((await registry.getExecution(execution.id))?.independentSources).toEqual([
    {
      taskId: source.id,
      executionId: first.id,
      generation: 1,
      taskRevision: 1,
      resultRef: sourceArtifact.uri,
      resultHash: sourceArtifact.hash,
    },
  ]);
  await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent-next') });
  await registry.settleExecution(execution.id, { expectedGeneration: 1, status: 'completed', result });
  expect(await registry.getExecution(execution.id)).toMatchObject({ status: 'completed' });
});

it('keeps a settled review filling its output when the reviewed artifact later changes', async () => {
  let current = true;
  const { registry } = await fixture(async (uri) =>
    current && uri === sourceArtifact.uri ? sourceArtifact.hash : null,
  );
  const source = await registry.createTask('Generate findings');
  const generated = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await registry.settleExecution(generated.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Review findings', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const first = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(first.id, 1, reviewPreparation());
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result: reviewResult });
  await reviewOutputFilled(registry);
  current = false;
  await reviewOutputFilled(registry);
});

it('reruns a completed review only with material it has not covered, and a later source run leaves it standing', async () => {
  const nextArtifact = { uri: 'session://tool-outputs/findings-next.json', hash: 'e'.repeat(64) };
  let live = sourceArtifact;
  const { registry } = await fixture(async (uri) => (uri === live.uri ? live.hash : null));
  const source = await registry.createTask('Generate findings');
  const generated = await registry.startExecution(source.id, {
    mode: 'direct',
    preparation: preparation('parent'),
    budget: { toolCalls: 4, maxToolCalls: 10 },
  });
  await registry.settleExecution(generated.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Review findings', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const reviewed = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
    budget: { toolCalls: 3, maxToolCalls: 8 },
  });
  await registry.bindExecutionPreparation(reviewed.id, 1, { ...reviewPreparation(), profileId: 'verifier' });
  await registry.settleExecution(reviewed.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: { ...reviewResult, reviewedArtifacts: [sourceArtifact] },
  });
  expect(await registry.independentReviewReads('verifier')).toEqual([[sourceArtifact]]);
  expect(await registry.independentReviewReads('investigator')).toEqual([]);
  const dependent = await registry.createTask('Use reviewed findings', { blockedBy: [review.id] });
  expect(await registry.canStart(dependent.id)).toBe(true);
  const rerun = { mode: 'subagent' as const, dispatch: 'wait' as const, requiredSkillIds: ['analysis-method'] };
  await expect(registry.startExecution(review.id, rerun)).rejects.toThrow('its result stands');
  await expect(
    registry.startExecution(review.id, { ...rerun, requestedInputArtifactRefs: [sourceArtifact.uri] }),
  ).rejects.toThrow('its result stands');

  // The source runs again and settles on a new record: the review that read the earlier one stays completed.
  live = nextArtifact;
  const next = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent-next') });
  expect(next).toMatchObject({ generation: 2, budget: { toolCalls: 0, maxToolCalls: 10 } });
  await registry.settleExecution(next.id, {
    expectedGeneration: 2,
    status: 'completed',
    result: { ...result, resultRef: live.uri, resultHash: live.hash },
  });
  expect(await registry.getTask(review.id)).toMatchObject({ status: 'completed' });
  expect(await registry.canStart(dependent.id)).toBe(true);
  await reviewOutputFilled(registry);
  expect(await registry.independentReviewReads('verifier')).toEqual([[sourceArtifact]]);
  const update = createTaskTools(registry).find((tool) => tool.name === 'task_update')!;
  await expect(
    update.execute('revise-with-status', {
      taskId: review.id,
      status: 'pending',
      description: 'Review the new source',
    }),
  ).rejects.toThrow('start another execution of this Task');
  await expect(update.execute('revise', { taskId: review.id, description: 'Review the new source' })).rejects.toThrow(
    'start another execution of this Task',
  );

  // The new source record is material the review has not covered, so the same Task runs again.
  const rereview = await registry.startExecution(review.id, {
    ...rerun,
    requestedInputArtifactRefs: [live.uri],
  });
  expect(rereview).toMatchObject({ generation: 2, budget: { toolCalls: 0, maxToolCalls: 8 } });
  await registry.bindExecutionPreparation(rereview.id, 2, {
    ...preparation('reviewer-next'),
    profileId: 'verifier',
    inputArtifacts: [live],
  });
  await registry.settleExecution(rereview.id, {
    expectedGeneration: 2,
    status: 'completed',
    result: { ...reviewResult, reviewedArtifacts: [live] },
  });
  expect(await registry.independentReviewReads('verifier')).toEqual([[sourceArtifact], [live]]);
  expect((await registry.getExecution(generated.id))?.result).toEqual(sourceResult);
  expect((await registry.getExecution(reviewed.id))?.independentSources?.[0]?.resultHash).toBe(sourceArtifact.hash);
});

it('names a Challenge as new material for a completed review to run again', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Generate findings');
  const generated = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await registry.settleExecution(generated.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Review findings', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const reviewed = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(reviewed.id, 1, reviewPreparation());
  await registry.settleExecution(reviewed.id, { expectedGeneration: 1, status: 'completed', result: reviewResult });
  const rerun = { mode: 'subagent' as const, dispatch: 'wait' as const, requiredSkillIds: ['analysis-method'] };
  await expect(registry.startExecution(review.id, rerun)).rejects.toThrow('its result stands');
  expect(await registry.startExecution(review.id, { ...rerun, requestedChallengeRefs: ['challenge-1'] })).toMatchObject(
    {
      generation: 2,
    },
  );
});

it('accumulates review reads across executions of the same review Task', async () => {
  const readB = { uri: 'session://tool-outputs/other.json', hash: 'f'.repeat(64) };
  const { registry } = await fixture(
    async (uri) => [sourceArtifact, readB].find((artifact) => artifact.uri === uri)?.hash ?? null,
  );
  const source = await registry.createTask('Generate findings');
  const generated = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await registry.settleExecution(generated.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Review findings', {
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const rerun = { mode: 'subagent' as const, dispatch: 'wait' as const, requiredSkillIds: ['analysis-method'] };
  const first = await registry.startExecution(review.id, rerun);
  await registry.bindExecutionPreparation(first.id, 1, { ...reviewPreparation(), profileId: 'verifier' });
  await registry.settleExecution(first.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: { ...reviewResult, reviewedArtifacts: [sourceArtifact] },
  });
  const second = await registry.startExecution(review.id, { ...rerun, requestedInputArtifactRefs: [readB.uri] });
  await registry.bindExecutionPreparation(second.id, 2, {
    ...reviewPreparation('reviewer-next'),
    profileId: 'verifier',
    inputArtifacts: [...reviewPreparation().inputArtifacts, readB],
  });
  await registry.settleExecution(second.id, {
    expectedGeneration: 2,
    status: 'completed',
    result: { ...reviewResult, reviewedArtifacts: [readB] },
  });
  expect(await registry.independentReviewReads('verifier')).toEqual([[sourceArtifact], [readB]]);
});

it('lets a completed plain Task start a second execution under the same id', async () => {
  const { registry } = await fixture();
  const task = await registry.createTask('Analyze material');
  const first = await registry.startExecution(task.id, { mode: 'direct' });
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result });
  const second = await registry.startExecution(task.id, { mode: 'direct' });
  expect(second).toMatchObject({ taskId: task.id, generation: 2 });
  expect((await registry.getExecution(first.id))?.result).toEqual(result);
});

it('continues a reviewed source on a revised snapshot while the earlier review stays completed', async () => {
  const revised = { uri: 'session://tool-outputs/findings-revised.json', hash: 'e'.repeat(64) };
  const { registry } = await fixture(
    async (uri) => [sourceArtifact, revised].find((artifact) => artifact.uri === uri)?.hash ?? null,
  );
  const source = await registry.createTask('Generate findings');
  const deadlineAt = Date.now() + 60_000;
  const first = await registry.startExecution(source.id, {
    mode: 'direct',
    preparation: preparation('parent'),
    budget: { toolCalls: 4, maxToolCalls: 10, deadlineAt },
  });
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Independent review', {
    blockedBy: [source.id],
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const reviewed = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(reviewed.id, 1, reviewPreparation());
  await registry.settleExecution(reviewed.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: { ...reviewResult, counterevidence: ['A source claim needs correction.'] },
  });
  await expect(
    registry.startExecution(review.id, { mode: 'subagent', dispatch: 'wait', requiredSkillIds: ['analysis-method'] }),
  ).rejects.toThrow('its result stands');
  const next = await registry.startExecution(source.id, {
    mode: 'direct',
    preparation: preparation('parent-next'),
    budget: { toolCalls: 0, maxToolCalls: 100, deadlineAt: deadlineAt + 60_000 },
  });
  expect(next).toMatchObject({
    generation: 2,
    budget: { toolCalls: 0, maxToolCalls: 100, deadlineAt: deadlineAt + 60_000 },
  });
  await registry.settleExecution(next.id, {
    expectedGeneration: 2,
    status: 'completed',
    result: { ...result, resultRef: revised.uri, resultHash: revised.hash },
  });
  expect(await registry.getTask(review.id)).toMatchObject({ status: 'completed' });
  await reviewOutputFilled(registry);
  const rereview = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
    requestedInputArtifactRefs: [revised.uri],
  });
  await registry.bindExecutionPreparation(rereview.id, 2, {
    ...preparation('reviewer-next'),
    inputArtifacts: [revised],
  });
  await registry.settleExecution(rereview.id, { expectedGeneration: 2, status: 'completed', result: reviewResult });
  await reviewOutputFilled(registry);
  expect((await registry.getExecution(first.id))?.result).toEqual(sourceResult);
  expect((await registry.getExecution(reviewed.id))?.independentSources?.[0]?.resultHash).toBe(sourceArtifact.hash);
});

it('continues a source after an independent partial review returns useful findings', async () => {
  const { registry } = await fixture();
  const source = await registry.createTask('Generate findings');
  const first = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Independent review', {
    blockedBy: [source.id],
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const reviewed = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(reviewed.id, 1, reviewPreparation());
  await registry.settleExecution(reviewed.id, {
    expectedGeneration: 1,
    status: 'partial',
    result: {
      ...result,
      disposition: 'partial',
      unresolved: [
        {
          gap: 'Check the cited source.',
          attempted: 'Read the summary only.',
          blocker: 'external',
          resumeWhen: 'The source is shared.',
        },
      ],
    },
  });
  expect(await registry.getTask(review.id)).toMatchObject({ status: 'partial' });
  expect(
    await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent-next') }),
  ).toMatchObject({ generation: 2 });
});

it('revalidates and repairs a stale source inside a completed parent without rerunning the settled review', async () => {
  const nextArtifact = { uri: 'session://tool-outputs/findings-next.json', hash: 'e'.repeat(64) };
  let live = sourceArtifact;
  const { registry } = await fixture(async (uri) => (uri === live.uri ? live.hash : null));
  const parent = await registry.createTask('Investigation');
  const parentRun = await registry.startExecution(parent.id, { mode: 'direct' });
  const source = await registry.createTask('Findings', { parentTaskId: parent.id });
  const generated = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent') });
  await registry.settleExecution(generated.id, { expectedGeneration: 1, status: 'completed', result: sourceResult });
  const review = await registry.createTask('Review', {
    parentTaskId: parent.id,
    executionRequirements: { ...delegated, independentOfTaskIds: [source.id] },
  });
  const reviewed = await registry.startExecution(review.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  await registry.bindExecutionPreparation(reviewed.id, 1, reviewPreparation());
  await registry.settleExecution(reviewed.id, { expectedGeneration: 1, status: 'completed', result });
  await registry.settleExecution(parentRun.id, { expectedGeneration: 1, status: 'completed', result: reviewResult });
  const dependent = await registry.createTask('Use investigation', { blockedBy: [parent.id] });
  await reviewOutputFilled(registry);
  expect(await registry.canStart(dependent.id)).toBe(true);

  live = nextArtifact;
  await expect(reviewOutputFilled(registry)).rejects.toThrow(/current|changed|verified/i);
  expect(await registry.canStart(dependent.id)).toBe(false);
  const stale = await registry.readConsistentSnapshot();
  expect(stale.tasks.find((task) => task.id === parent.id)).toMatchObject({ status: 'blocked' });
  expect(stale.tasks.find((task) => task.id === source.id)).toMatchObject({ status: 'blocked' });
  expect(stale.tasks.find((task) => task.id === review.id)).toMatchObject({ status: 'completed' });
  const listing = await createTaskTools(registry)
    .find((tool) => tool.name === 'task_list')!
    .execute('list', {} as never);
  expect(listing.content[0]).toMatchObject({ text: expect.stringContaining('Completion requires revalidation') });
  await expect(registry.createTask('Unrelated new work', { parentTaskId: parent.id })).rejects.toThrow(/terminal/);

  const next = await registry.startExecution(source.id, { mode: 'direct', preparation: preparation('parent-retry') });
  await registry.settleExecution(next.id, {
    expectedGeneration: 2,
    status: 'completed',
    result: { ...result, resultRef: live.uri, resultHash: live.hash },
  });
  await reviewOutputFilled(registry);
  expect(await registry.canStart(dependent.id)).toBe(true);
  expect((await registry.readConsistentSnapshot()).tasks.find((task) => task.id === parent.id)).toMatchObject({
    status: 'completed',
  });
  expect(await registry.listExecutions(parent.id)).toHaveLength(1);
  expect(await registry.listExecutions(review.id)).toHaveLength(1);
});

it('retries a re-run child that settled partial inside a completed parent', async () => {
  const { registry } = await fixture();
  const parent = await registry.createTask('Investigation');
  const parentRun = await registry.startExecution(parent.id, { mode: 'direct' });
  const child = await registry.createTask('Findings', { parentTaskId: parent.id });
  const first = await registry.startExecution(child.id, { mode: 'direct' });
  await registry.settleExecution(first.id, { expectedGeneration: 1, status: 'completed', result });
  await registry.settleExecution(parentRun.id, { expectedGeneration: 1, status: 'completed', result });
  const interrupted = await registry.startExecution(child.id, { mode: 'direct' });
  await registry.settleExecution(interrupted.id, {
    expectedGeneration: 2,
    status: 'partial',
    result: { ...result, disposition: 'partial' },
  });
  expect(await registry.startExecution(child.id, { mode: 'direct' })).toMatchObject({ generation: 3 });
});

it('starts a retry with its own limits and consumption and rejects stale proof', async () => {
  const { registry } = await fixture();
  const task = await registry.createTask('Analyze material', { executionRequirements: delegated });
  const deadlineAt = Date.now() + 60_000;
  const first = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
    budget: { toolCalls: 3, maxToolCalls: 8, deadlineAt },
  });
  await registry.bindExecutionPreparation(first.id, 1, preparation());
  await registry.settleExecution(first.id, {
    expectedGeneration: 1,
    status: 'partial',
    result: { ...result, disposition: 'partial' },
  });
  const second = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
    budget: { toolCalls: 0, maxToolCalls: 12, deadlineAt: Date.now() + 120_000 },
  });
  expect(second).toMatchObject({ generation: 2, budget: { toolCalls: 0, maxToolCalls: 12 } });
  expect(second.preparation).toBeUndefined();
  await expect(registry.bindExecutionPreparation(first.id, 1, preparation())).rejects.toThrow('Stale');
  await registry.settleExecution(second.id, {
    expectedGeneration: 2,
    status: 'partial',
    result: { ...result, disposition: 'partial' },
  });
  const third = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    requiredSkillIds: ['analysis-method'],
  });
  expect(third).toMatchObject({ generation: 3, budget: { toolCalls: 0, maxToolCalls: 12 } });
  expect(third.budget.deadlineAt).toBeUndefined();
  await expect(
    registry.settleExecution(second.id, { expectedGeneration: 1, status: 'completed', result }),
  ).rejects.toThrow('Stale');
});

it('parses strict tool constraints and does not accept metadata as their substitute', async () => {
  const { registry } = await fixture();
  const tools = createTaskTools(registry);
  const create = tools.find((tool) => tool.name === 'task_create')!;
  const update = tools.find((tool) => tool.name === 'task_update')!;
  await expect(
    create.execute('bad', {
      tasks: [{ subject: 'Bad', executionRequirements: { ...delegated, arbitraryGrant: true } }],
    } as never),
  ).rejects.toThrow();
  const value = await create.execute('create', {
    tasks: [{ subject: 'Required review', executionRequirements: { mode: 'subagent' } }],
  } as never);
  const taskId = (value.details as { ids: string[] }).ids[0];
  await expect(
    update.execute('start', { taskId, status: 'in_progress', metadata: { mode: 'subagent' } } as never),
  ).rejects.toThrow();
  await expect(update.execute('start', { taskId, status: 'in_progress' } as never)).rejects.toThrow(
    'requires subagent',
  );
  expect(TaskExecutionRequirementsSchema.safeParse({ mode: 'direct', independentOfTaskIds: ['source'] }).success).toBe(
    false,
  );
});
