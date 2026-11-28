import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FileTaskStore, TaskRegistry } from '../tasks';
import { snapshotTaskRequirement } from '../tasks/TaskExecutionRequirements';
import { MissionCompletionError } from '../../investigation/missionCompletionContract';
import { rdcExecutionReceipts } from '../../rdc/RdcExecutionReceipts';
import { planArtifactWriter } from '../../sessions/run/sessionPlanArtifact';
import { executionReceiptFixtures } from '../../testing/investigationExecutionFixtures';
import { createApprovedGoalContinuation } from './ApprovedGoalContinuation';
import { listActiveDelegations } from './DirectTaskTurnLifecycle';
import { TurnHandle } from './TurnCoordinator';
import type { PlanTaskRequirement } from '../../sessions/run/planTaskRequirements';
import type { PreparedAgentRuntime } from './orchestratorTypes';

vi.mock('./DirectTaskTurnLifecycle', () => ({ listActiveDelegations: vi.fn(async () => []) }));

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(listActiveDelegations).mockReset().mockResolvedValue([]);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'approved-goal-continuation-'));
  roots.push(root);
  let approved: PlanTaskRequirement[] = [];
  const registry = new TaskRegistry(new FileTaskStore(root, async () => approved));
  const turn = new TurnHandle({ sessionKey: randomUUID(), turnId: randomUUID(), generation: 1 });
  turn.requiresApprovedGoalClosure = true;
  return {
    registry,
    turn,
    approve: (tasks: PlanTaskRequirement[]) => {
      approved = tasks;
    },
  };
}

const unresolvedPartial = (gap = 'Revise the claim.', hash = 'a') => ({
  disposition: 'partial' as const,
  evidenceRefs: [{ uri: 'session://tool-outputs/result.json', hash: hash.repeat(64) }],
  result: {
    summary: 'One claim still needs revision.',
    outputs: {},
    counterevidence: [],
    unresolved: [
      { gap, attempted: 'Fixture attempt.', blocker: 'external' as const, resumeWhen: 'Fixture condition.' },
    ],
    scope: 'approved goal',
    sideEffects: [],
    recoveryState: [],
  },
});

it('reviews an incomplete approved Task once per Task state without changing consumption', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Resolve the approved question');
  approve([snapshotTaskRequirement(task)]);
  const deadlineAt = Date.now() + 60_000;
  const first = await registry.startExecution(task.id, {
    mode: 'direct',
    budget: { toolCalls: 3, maxToolCalls: 9, deadlineAt },
  });
  await registry.settleExecution(first.id, {
    expectedGeneration: 1,
    status: 'blocked',
    result: { disposition: 'blocked', summary: 'One branch is unverified.', outputs: {} },
  });
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  const declaration = { disposition: 'partial' as const, evidenceRefs: [] };
  turn.completionDeclaration = declaration;
  const feedback = await goal.reviewDeclaration(declaration);
  expect(feedback).toContain(task.id);
  expect(feedback).toContain('One branch is unverified.');
  expect(feedback).toMatch(/do not repeat/iu);
  expect(feedback).toContain('perform the next check now and call turn_complete again before your reply');
  expect(feedback).toContain('reread the frozen plan');
  expect(turn.completionDeclaration).toBe(declaration);
  expect((await registry.getExecution(first.id))?.budget).toMatchObject({ toolCalls: 3, maxToolCalls: 9, deadlineAt });
  expect(await goal.reviewDeclaration(declaration)).toBeUndefined();

  const second = await registry.startExecution(task.id, { mode: 'direct' });
  expect(second.budget).toMatchObject({ toolCalls: 3, maxToolCalls: 9, deadlineAt });
  await registry.settleExecution(second.id, {
    expectedGeneration: 2,
    status: 'blocked',
    result: { disposition: 'blocked', summary: 'A different condition is unavailable.', outputs: {} },
  });
  expect(await goal.reviewDeclaration({ disposition: 'blocked', evidenceRefs: [] })).toContain(
    'A different condition is unavailable.',
  );
});

it('reviews an unresolved partial once however often its evidence is rewritten', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Review the approved result');
  approve([snapshotTaskRequirement(task)]);
  const execution = await registry.startExecution(task.id, { mode: 'direct' });
  await registry.settleExecution(execution.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: { disposition: 'completed', summary: 'Review done.', outputs: {} },
  });
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  expect(await goal.reviewDeclaration(unresolvedPartial())).toContain('approved Tasks are settled');
  expect(await goal.reviewDeclaration(unresolvedPartial('Revise the claim.', 'b'))).toBeUndefined();
  expect(await goal.reviewDeclaration(unresolvedPartial('Revise the second claim.', 'b'))).toContain(
    'approved Tasks are settled',
  );
  expect(
    await goal.reviewDeclaration({ ...unresolvedPartial('Another claim.'), disposition: 'blocked' }),
  ).toBeUndefined();
  // The terminal check never sends a reviewed partial back for another round.
  turn.completionDeclaration = unresolvedPartial();
  expect(await goal.closingCheck()).toBeUndefined();
});

it('requires a new declaration after further tool work but accepts a new declaration', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Approved work');
  approve([snapshotTaskRequirement(task)]);
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  const declaration = { disposition: 'partial' as const, evidenceRefs: [] };
  turn.completionDeclaration = declaration;
  expect(await goal.reviewDeclaration(declaration)).toContain('Approved Goal Reassessment');
  turn.policyBudget.toolCalls++;
  expect(await goal.closingCheck()).toContain('Incomplete Approved Obligation');
  expect(turn.completionDeclaration).toBeNull();

  const updated = { disposition: 'blocked' as const, evidenceRefs: [] };
  turn.completionDeclaration = updated;
  expect(await goal.closingCheck()).toBeUndefined();
  expect(turn.completionDeclaration).toBe(updated);
});

it('compares a claimed strategy blocker to the frozen plan and signed use, even when all Tasks are settled', async () => {
  const { registry, turn } = await fixture();
  const plan = { uri: 'session://plans/scope.md', hash: 'a'.repeat(64) };
  const approved: NonNullable<PreparedAgentRuntime['approvedExecution']> = {
    offer: {
      sourceAgentId: 'debugger',
      targetAgentId: 'general',
      plan,
      requiredSkillIds: [],
      label: 'Execute',
      prompt: 'Investigate the symptom',
      approvedAt: 10,
    },
    investigation: {
      mission: 'debugger',
      authorizations: [
        {
          operation: 'rd.shader.edit_and_replace',
          target: { stage: 'ps' },
          targetCondition: 'The draw that produces the user-selected region.',
          effect: 'shader_replacement',
          maxInstances: 4,
          reversibility: 'rollback-before-next',
        },
      ],
    },
  };
  const read = vi.spyOn(planArtifactWriter, 'readMarkdown').mockReturnValue({
    ...plan,
    markdown: 'Compare both candidate mechanisms on this replay.\n\n## Execution references\nprivate-appendix',
  });
  const receipt = {
    ...executionReceiptFixtures('session', 'control')[1],
    args: { stage: 'ps' },
  };
  const list = vi
    .spyOn(rdcExecutionReceipts, 'list')
    .mockReturnValue([
      receipt,
      { ...receipt, completedAt: 9 },
      { ...receipt, args: { stage: 'vs' } },
      { ...receipt, evidence: { kind: 'rollback', replacementId: 'replacement' } },
    ]);
  try {
    const goal = createApprovedGoalContinuation(turn, 'session', registry);
    const candidate = unresolvedPartial('Current mechanism remains unverified.');
    const declaration = {
      ...candidate,
      disposition: 'blocked' as const,
      result: {
        ...candidate.result,
        unresolved: [{ ...candidate.result.unresolved[0], blocker: 'strategy' as const }],
      },
    };
    const feedback = await goal.reviewDeclaration(declaration, approved);
    expect(read).toHaveBeenCalledWith('session', plan.uri, plan.hash);
    expect(feedback).toContain('Compare both candidate mechanisms on this replay.');
    expect(feedback).not.toContain('private-appendix');
    expect(feedback).toContain('The draw that produces the user-selected region.');
    expect(feedback).toContain('"maxInstances":4');
    expect(feedback).toContain('"applied":1');
    expect(await goal.reviewDeclaration(declaration, approved)).toBeUndefined();
    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
    list.mockRestore();
  }
});

it('reviews the same open work again once a host-verified condition changes', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Approved work');
  approve([snapshotTaskRequirement(task)]);
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  const declaration = { disposition: 'partial' as const, evidenceRefs: [] };
  expect(await goal.reviewDeclaration(declaration)).toBeDefined();
  expect(await goal.reviewDeclaration(declaration)).toBeUndefined();
  goal.noteConditionsChanged('The entry position is verified again.');
  expect(await goal.reviewDeclaration(declaration)).toContain('The entry position is verified again.');
});

it('invalidates a declaration when its report reference or other completion conditions fail', async () => {
  const { registry, turn } = await fixture();
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
  expect(
    await goal.closingCheck(() => {
      throw new MissionCompletionError('report_not_bound', 'Missing reference.');
    }),
  ).toContain('call turn_complete again');
  expect(turn.completionDeclaration).toBeNull();

  turn.completionDeclaration = { disposition: 'completed', evidenceRefs: [] };
  expect(
    await goal.closingCheck(() => {
      throw new MissionCompletionError('open_challenge', 'Challenge remains open.');
    }),
  ).toContain('call turn_complete again');
  expect(turn.completionDeclaration).toBeNull();
});

it('preserves cancellation, explicit limits, pending handoffs and turns without an approved goal', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Approved work');
  approve([snapshotTaskRequirement(task)]);
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  turn.completionDeclaration = { disposition: 'cancelled', evidenceRefs: [] };
  expect(await goal.closingCheck()).toBeUndefined();
  turn.completionDeclaration = { disposition: 'budget_paused', evidenceRefs: [] };
  expect(await goal.closingCheck()).toBeUndefined();
  const partial = { disposition: 'partial' as const, evidenceRefs: [] };
  for (const remaining of [1, 2]) {
    turn.providerLoopBudget = { remaining, limit: 5 };
    expect(await goal.reviewDeclaration(partial)).toBeUndefined();
  }
  turn.providerLoopBudget = null;
  turn.requiresApprovedGoalClosure = false;
  expect(await goal.reviewDeclaration(partial)).toBeUndefined();
  turn.requiresApprovedGoalClosure = true;
  turn.pendingHandoff = { turnId: turn.turnId, fromAgentId: 'general', toProfile: 'debugger', prompt: '', label: '' };
  expect(await goal.reviewDeclaration({ disposition: 'blocked', evidenceRefs: [] })).toBeUndefined();
  turn.pendingHandoff = null;
  await turn.abortAndJoin({ reason: 'user_stop' });
  expect(await goal.reviewDeclaration(partial)).toBeUndefined();
  expect(await goal.closingCheck()).toBeUndefined();
});

it('leaves an active background delegation and unrelated work alone', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Approved work');
  approve([snapshotTaskRequirement(task)]);
  const execution = await registry.startExecution(task.id, { mode: 'subagent' });
  vi.mocked(listActiveDelegations).mockResolvedValue([execution]);
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  const partial = { disposition: 'partial' as const, evidenceRefs: [] };
  expect(await goal.reviewDeclaration(partial)).toBeUndefined();

  vi.mocked(listActiveDelegations).mockResolvedValue([]);
  approve([]);
  expect(await goal.reviewDeclaration(partial)).toBeUndefined();
});

it('does not hide errors reading the approved Task state', async () => {
  const { registry, turn } = await fixture();
  vi.spyOn(registry, 'assertApprovedTasksCompleted').mockRejectedValue(new Error('storage unavailable'));
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  await expect(goal.reviewDeclaration({ disposition: 'partial', evidenceRefs: [] })).rejects.toThrow(
    'storage unavailable',
  );
});

it('reports a changed approved requirement once while still allowing an honest partial', async () => {
  const { registry, turn } = await fixture();
  vi.spyOn(registry, 'assertApprovedTasksCompleted').mockRejectedValue(
    new Error('TASK_EXECUTION_REQUIREMENTS: approved Task changed'),
  );
  const goal = createApprovedGoalContinuation(turn, 'session', registry);
  expect(await goal.reviewDeclaration({ disposition: 'partial', evidenceRefs: [] })).toContain('approved Task changed');
  expect(await goal.reviewDeclaration({ disposition: 'partial', evidenceRefs: [] })).toBeUndefined();
});

it('restates the recorded frontier and open Challenge follow-ups in a single reassessment', async () => {
  const { registry, turn, approve } = await fixture();
  const task = await registry.createTask('Investigate the approved symptom');
  approve([snapshotTaskRequirement(task)]);
  const execution = await registry.startExecution(task.id, { mode: 'direct' });
  await registry.settleExecution(execution.id, {
    expectedGeneration: 1,
    status: 'completed',
    result: { disposition: 'completed', summary: 'Partial evidence.', outputs: {} },
  });
  const entry = (artifactId: string, kind: string, status: string, createdAt = '2026-11-11T00:00:00Z') => ({
    artifactId,
    kind,
    status,
    createdAt,
  });
  const records: Record<string, unknown> = {
    old: { checkpointId: 'cp-old', unresolvedFrontier: 'stale frontier' },
    cp1: { checkpointId: 'cp-1', unresolvedFrontier: 'Read native values around the candidate region.' },
    cp2: { checkpointId: 'cp-2', unresolvedFrontier: 'Confirm which draw covers the candidate region.' },
    ch1: {
      challengeId: 'ch-1',
      targetRef: { type: 'claim', id: 'claim-anchor' },
      statement: 'Anchor unproven.',
      requiredFollowUp: 'Compare the draw-call overlay with the candidate rectangle.',
      status: 'open',
    },
    ch2: {
      challengeId: 'ch-2',
      targetRef: { type: 'evidence', id: 'ev-1' },
      statement: 'Settled.',
      status: 'resolved',
    },
  };
  const index = [
    entry('old', 'checkpoint', 'superseded', '2026-11-12T00:00:00Z'),
    entry('cp1', 'checkpoint', 'ready'),
    entry('cp2', 'checkpoint', 'draft', '2026-11-11T01:00:00Z'),
    entry('ch1', 'challenge', 'ready'),
    entry('ch2', 'challenge', 'ready'),
  ];
  const investigation = {
    list: (_session: string, filter: { kind: string }) => index.filter((item) => item.kind === filter.kind),
    readRecord: (_session: string, artifactId: string) => ({ record: records[artifactId] }),
  } as never;
  const goal = createApprovedGoalContinuation(turn, 'session', registry, investigation);
  const declaration = {
    disposition: 'partial' as const,
    evidenceRefs: [],
    result: {
      summary: 'Anchor not established.',
      outputs: {},
      counterevidence: [],
      unresolved: [
        {
          gap: 'Anchor the symptom.',
          attempted: 'Fixture attempt.',
          blocker: 'external' as const,
          resumeWhen: 'Fixture condition.',
        },
      ],
      scope: 'approved goal',
      sideEffects: [],
      recoveryState: [],
    },
  };
  const feedback = await goal.reviewDeclaration(declaration);
  expect(feedback).toContain('cp-2');
  expect(feedback).toContain('Confirm which draw covers the candidate region.');
  expect(feedback).toContain('ch-1 on claim claim-anchor: Compare the draw-call overlay with the candidate rectangle.');
  expect(feedback).not.toMatch(/stale frontier|cp-1|ch-2/u);
  expect(await goal.reviewDeclaration(declaration)).toBeUndefined();

  const unreadable = createApprovedGoalContinuation(turn, 'session', registry, {
    list: () => {
      throw new Error('INVESTIGATION_STORE_CORRUPT: index unreadable');
    },
  } as never);
  expect(await unreadable.reviewDeclaration(declaration)).toContain(
    'Recorded investigation work could not be read: INVESTIGATION_STORE_CORRUPT',
  );
});
