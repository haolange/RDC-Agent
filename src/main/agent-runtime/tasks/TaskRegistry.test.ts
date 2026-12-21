import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  hypothesisClaim,
  writeDraft,
} from '../../testing/investigationTestFixtures';
import { unresolvedSubjects } from '../../investigation/investigationSubjects';
import { TaskRegistry } from './TaskRegistry';
import { FileTaskStore } from './TaskStore';
import { addTaskChangeListener, type TaskChange } from './taskChangeListeners';
import type { ProjectedTaskItem } from './taskProjection';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

it('numbers Tasks in creation order across calls and never hands a number out twice', async () => {
  const registry = await createRegistry();
  const [first, second] = await registry.createTasks([{ subject: 'Open capture' }, { subject: 'Find the draw' }]);
  const third = await registry.createTask('Explain the result');
  expect([first?.number, second?.number, third.number]).toEqual([1, 2, 3]);
  await registry.cancelTask(second!.id, 'Not needed');
  expect((await registry.createTask('Check the fix')).number).toBe(4);
});

async function createRegistry(): Promise<TaskRegistry> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  return new TaskRegistry(dir);
}

/** A registry over a store that announces its writes, with the announcements it made. */
async function announcingRegistry(options: { changeOrigin?: string } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  const changes: TaskChange[] = [];
  const snapshots: ProjectedTaskItem[][] = [];
  stopListening = addTaskChangeListener(async (change) => {
    changes.push(change);
    snapshots.push(await change.snapshot());
  });
  return {
    registry: new TaskRegistry(new FileTaskStore(dir, { changeScope: 'session' }), options),
    changes,
    snapshots,
  };
}
let stopListening: (() => void) | undefined;
afterEach(() => {
  stopListening?.();
  stopListening = undefined;
});

it('preserves active ownership on a pending request and starts a settled retry with its own consumption', async () => {
  const registry = await createRegistry();
  const [task] = await registry.createTasks([
    { subject: 'Independent review', completionRequirements: [{ key: 'review', kind: 'text' }] },
  ]);
  const direct = await registry.startExecution(task.id, { mode: 'direct', budget: { maxToolCalls: 30, toolCalls: 2 } });
  await expect(registry.updateTask(task.id, { status: 'pending' })).rejects.toThrow('active execution');
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'in_progress', currentExecutionId: direct.id });
  expect(await registry.getExecution(direct.id)).toMatchObject({ status: 'running', generation: 1 });
  await expect(registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' })).rejects.toThrow(
    'create a child Task with parentTaskId',
  );
  const nestedTask = await registry.createTask('Separate independent review', { parentTaskId: task.id });
  const nestedExecution = await registry.startExecution(nestedTask.id, {
    mode: 'subagent',
    dispatch: 'wait',
    parentExecutionId: direct.id,
  });
  await registry.settleExecution(nestedExecution.id, {
    status: 'completed',
    expectedGeneration: nestedExecution.generation,
    result: { disposition: 'completed', summary: 'Independent review complete.', outputs: {} },
  });
  expect((await registry.getExecution(direct.id))?.status).toBe('running');
  await registry.settleExecution(direct.id, {
    status: 'partial',
    expectedGeneration: direct.generation,
    result: {
      disposition: 'partial',
      summary: 'Direct execution was claimed before delegation; review was not performed.',
      outputs: {},
      missingRequirements: ['review'],
    },
  });
  const child = await registry.startExecution(task.id, {
    mode: 'subagent',
    dispatch: 'wait',
    budget: { maxToolCalls: 30, toolCalls: 0 },
  });
  expect(child).toMatchObject({ mode: 'subagent', generation: 2, budget: { maxToolCalls: 30, toolCalls: 0 } });
});

it('keeps a Task from completing while an open Challenge disputes what its result cites', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  let open = [{ challengeId: 'challenge-scope', followUp: 'Narrow the claim to the sampled region.' }];
  const registry = new TaskRegistry(dir, { openChallengesForResult: async () => open });
  const [task] = await registry.createTasks([{ subject: 'Locate the first bad event' }]);
  const first = await registry.startExecution(task.id, { mode: 'direct' });
  const result = { disposition: 'completed' as const, summary: 'Located.', outputs: {} };
  await expect(
    registry.settleExecution(first.id, { status: 'completed', expectedGeneration: first.generation, result }),
  ).rejects.toThrow('challenge-scope (Narrow the claim to the sampled region.)');
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'in_progress' });

  open = [];
  await registry.settleExecution(first.id, { status: 'completed', expectedGeneration: first.generation, result });
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'completed' });
});

it('settles a disputed Task that an independent review checks, leaving the Challenge to that review', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  const open = [{ challengeId: 'challenge-scope', followUp: 'Narrow the claim to the sampled region.' }];
  const finding = { uri: 'session://tool-outputs/location.json', hash: 'd'.repeat(64) };
  const store = new FileTaskStore(dir, {
    openChallengesForResult: async () => open,
    reviewArtifactHash: async (uri) => (uri === finding.uri ? finding.hash : null),
  });
  const registry = new TaskRegistry(store);
  const source = await registry.createTask('Locate the first bad event');
  await registry.createTask('Review the location', {
    blockedBy: [source.id],
    executionRequirements: { mode: 'subagent', requiredSkillIds: [], independentOfTaskIds: [source.id] },
  });
  const execution = await registry.startExecution(source.id, { mode: 'direct' });
  const result = {
    disposition: 'completed' as const,
    summary: 'Narrowed.',
    outputs: {},
    resultRef: finding.uri,
    resultHash: finding.hash,
  };
  await registry.settleExecution(execution.id, { status: 'completed', expectedGeneration: 1, result });
  expect(await registry.getTask(source.id)).toMatchObject({ status: 'completed' });
});

it('settles an evidence deliverable only when its value names a current investigation record', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  const { service } = createInvestigationHarness();
  await writeDraft(service, 'world_state', baselineWorld('ws-baseline'));
  await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-shadow'));
  const registry = new TaskRegistry(dir, {
    unresolvedEvidenceRecords: async (recordIds) => unresolvedSubjects(await service.snapshot(SESSION_ID), recordIds),
  });
  const [task] = await registry.createTasks([
    { subject: 'Locate the shadow fault', completionRequirements: [{ key: 'root_cause', kind: 'evidence' }] },
  ]);
  const execution = await registry.startExecution(task.id, { mode: 'direct' });
  const settle = (value: string) =>
    registry.settleExecution(execution.id, {
      status: 'completed',
      expectedGeneration: execution.generation,
      result: { disposition: 'completed', summary: 'Located.', outputs: { root_cause: value } },
    });

  await expect(settle('the shadow pass samples the wrong cascade')).rejects.toThrow(
    '"root_cause" (evidence): "the shadow pass samples the wrong cascade" names no current Claim, Evidence or Experiment',
  );
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'in_progress' });

  await settle('claim-shadow');
  expect(await registry.getTask(task.id)).toMatchObject({ status: 'completed' });
});

it('fills each required output from whichever completed Task holds it, naming each one still missing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  const { service } = createInvestigationHarness();
  await writeDraft(service, 'world_state', baselineWorld('ws-baseline'));
  await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-shadow'));
  const registry = new TaskRegistry(dir, {
    unresolvedEvidenceRecords: async (recordIds) => unresolvedSubjects(await service.snapshot(SESSION_ID), recordIds),
  });
  const required = [
    { key: 'root_cause', kind: 'evidence' },
    { key: 'fix', kind: 'text' },
  ] as const;
  const complete = async (subject: string, outputs: Record<string, string>) => {
    const [task] = await registry.createTasks([{ subject }]);
    const execution = await registry.startExecution(task.id, { mode: 'direct' });
    await registry.settleExecution(execution.id, {
      status: 'completed',
      expectedGeneration: execution.generation,
      result: { disposition: 'completed', summary: 'Done.', outputs },
    });
  };
  const missing = async () =>
    (await registry.requiredOutputGaps(required)).map(({ key, reason }) => `${key}: ${reason}`);

  expect(await missing()).toEqual([
    'root_cause: no completed Task returns "root_cause" in its result.outputs.',
    'fix: no completed Task returns "fix" in its result.outputs.',
  ]);
  await complete('Guess the fault', { root_cause: 'the shadow pass samples the wrong cascade' });
  expect((await missing())[0]).toContain('names no current Claim, Evidence or Experiment');
  await complete('Locate the fault', { root_cause: 'claim-shadow' });
  await complete('Propose the change', { fix: 'Clamp the cascade index.' });
  expect(await missing()).toEqual([]);
});

describe('TaskRegistry', () => {
  it('rejects direct execution when a Task requires isolated delegation', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Independent material analysis', {
      completionRequirements: [{ key: 'analysis', kind: 'text' }],
      executionRequirements: { mode: 'subagent', requiredSkillIds: ['analysis-method'], independentOfTaskIds: [] },
    });
    await expect(registry.startExecution(task.id, { mode: 'direct' })).rejects.toThrow('TASK_EXECUTION_REQUIREMENTS');
    expect(await registry.listExecutions(task.id)).toHaveLength(0);
    expect((await registry.getTask(task.id))?.status).toBe('pending');
  });

  it('diagnoses a request already over its own cap without consuming a retry generation', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Continue bounded work');
    const deadlineAt = Date.now() + 60_000;
    const first = await registry.startExecution(task.id, {
      mode: 'direct',
      budget: { maxToolCalls: 20, toolCalls: 8, maxSubagents: 3, subagents: 1, deadlineAt },
    });
    await registry.settleExecution(first.id, {
      expectedGeneration: first.generation,
      status: 'partial',
      result: { disposition: 'partial', summary: 'Increment remains.', outputs: {} },
    });
    await expect(
      registry.startExecution(task.id, {
        mode: 'subagent',
        dispatch: 'wait',
        budget: { maxToolCalls: 4, toolCalls: 8 },
      }),
    ).rejects.toThrow('consumed 8 of 4');
    await expect(
      registry.startExecution(task.id, {
        mode: 'subagent',
        dispatch: 'wait',
        budget: { maxSubagents: 0, subagents: 1 },
      }),
    ).rejects.toThrow('started 1 of 0');
    expect(await registry.listExecutions(task.id)).toHaveLength(1);
    const next = await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: { maxToolCalls: 20, maxSubagents: 1, toolCalls: 0, subagents: 0, deadlineAt: Date.now() + 120_000 },
    });
    expect(next).toMatchObject({
      generation: 2,
      budget: {
        toolCalls: 0,
        subagents: 0,
        maxToolCalls: 20,
        maxSubagents: 1,
        deadlineAt: expect.any(Number),
      },
    });
  });

  it('supports create / get / list / update CRUD', async () => {
    const registry = await createRegistry();
    const created = await registry.createTask('Implement login', {
      description: 'Wire auth endpoints',
      executionRequired: false,
    });
    expect(created.id).toMatch(/^task_/);
    expect(created.status).toBe('pending');
    expect(created.subject).toBe('Implement login');

    const loaded = await registry.getTask(created.id);
    expect(loaded).toMatchObject({ id: created.id, subject: 'Implement login' });

    const updated = await registry.updateTask(created.id, {
      status: 'in_progress',
      subject: 'Implement login API',
    });
    expect(updated.status).toBe('in_progress');
    expect(updated.subject).toBe('Implement login API');

    const listed = await registry.listTasks();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
  });

  it('allows independent parallel executions and requires a blocked reason', async () => {
    const registry = await createRegistry();
    const first = await registry.createTask('First');
    const second = await registry.createTask('Second');
    const third = await registry.createTask('Third');

    const firstRun = await registry.startExecution(first.id, { mode: 'subagent', dispatch: 'wait' });
    const secondRun = await registry.startExecution(second.id, { mode: 'subagent', dispatch: 'wait' });
    expect(firstRun.status).toBe('running');
    expect(secondRun.status).toBe('running');
    await expect(registry.updateTask(third.id, { status: 'blocked' })).rejects.toThrow(/statusReason/);

    const blocked = await registry.updateTask(third.id, {
      status: 'blocked',
      statusReason: 'Waiting for a capture.',
    });
    expect(blocked.statusReason).toBe('Waiting for a capture.');

    const cancelled = await registry.updateTask(third.id, { status: 'cancelled' });
    expect(cancelled.statusReason).toBe('Cancelled by task owner.');
  });
  it('maintains bidirectional blockedBy / blocks links', async () => {
    const registry = await createRegistry();
    const upstream = await registry.createTask('Upstream');
    const downstream = await registry.createTask('Downstream', {
      blockedBy: [upstream.id],
    });

    const refreshedUpstream = await registry.getTask(upstream.id);
    expect(downstream.blockedBy).toEqual([upstream.id]);
    expect(refreshedUpstream?.blocks).toEqual([downstream.id]);
  });

  it('unlocks pending dependents when blocker completes', async () => {
    const registry = await createRegistry();
    const a = await registry.createTask('A');
    const b = await registry.createTask('B', { blockedBy: [a.id] });

    expect(await registry.canStart(b.id)).toBe(false);
    const execution = await registry.startExecution(a.id, { mode: 'direct' });
    await registry.settleExecution(execution.id, {
      status: 'completed',
      expectedGeneration: execution.generation,
      result: { disposition: 'completed', summary: 'Done', outputs: {} },
    });
    expect(await registry.canStart(b.id)).toBe(true);

    const unblocked = await registry.getUnblockedTasks(a.id);
    expect(unblocked.map((task) => task.id)).toEqual([b.id]);
  });

  it('unlocks dependents of a partial result that carries a deliverable reference', async () => {
    const registry = await createRegistry();
    const a = await registry.createTask('A');
    const b = await registry.createTask('B', { blockedBy: [a.id] });
    const execution = await registry.startExecution(a.id, { mode: 'direct' });
    await registry.settleExecution(execution.id, {
      status: 'partial',
      expectedGeneration: execution.generation,
      result: { disposition: 'partial', summary: 'Located the draw; cause uncertain.', outputs: {} },
    });
    // Without a deliverable reference there is nothing for the dependent to build on.
    expect(await registry.canStart(b.id)).toBe(false);
    const again = await registry.startExecution(a.id, { mode: 'direct' });
    await registry.settleExecution(again.id, {
      status: 'partial',
      expectedGeneration: again.generation,
      result: {
        disposition: 'partial',
        summary: 'Located the draw; cause uncertain.',
        outputs: {},
        resultRef: 'session://investigation/report.json',
        resultHash: `sha256:${'a'.repeat(64)}`,
      },
    });
    expect(await registry.canStart(b.id)).toBe(true);
  });

  it('rejects dependency cycles on update addBlockedBy', async () => {
    const registry = await createRegistry();
    const a = await registry.createTask('A');
    const b = await registry.createTask('B', { blockedBy: [a.id] });

    await expect(registry.updateTask(a.id, { addBlockedBy: [b.id] })).rejects.toThrow(/dependency cycle/);
  });

  it('rejects self-dependency cycles', async () => {
    const registry = await createRegistry();
    const a = await registry.createTask('A');
    await expect(registry.updateTask(a.id, { addBlockedBy: [a.id] })).rejects.toThrow(/cannot depend on itself/);
  });

  it('rejects cycles introduced via addBlocks', async () => {
    const registry = await createRegistry();
    const a = await registry.createTask('A');
    const b = await registry.createTask('B', { blockedBy: [a.id] });

    await expect(registry.updateTask(b.id, { addBlocks: [a.id] })).rejects.toThrow(/dependency cycle/);
  });

  it('rejects empty subject', async () => {
    const registry = await createRegistry();
    await expect(registry.createTask('   ')).rejects.toThrow(/subject/);
  });

  it('creates a batch in one persist pass and announces one change', async () => {
    const { registry, changes, snapshots } = await announcingRegistry();
    const created = await registry.createTasks([{ subject: 'First' }, { subject: 'Second' }, { subject: 'Third' }]);
    expect(created.map((task) => task.subject)).toEqual(['First', 'Second', 'Third']);
    expect(changes.map((change) => `${change.type}:${change.task.subject}`)).toEqual(['created:Third']);
    expect(snapshots[0]!.map((item) => item.title)).toEqual(['First', 'Second', 'Third']);
    expect((await registry.listTasks()).map((task) => task.subject)).toEqual(['First', 'Second', 'Third']);
  });

  it('announces under the store scope and names a delegated writer as the origin', async () => {
    const owner = await announcingRegistry();
    await owner.registry.createTask('Owner write');
    stopListening?.();
    const child = await announcingRegistry({ changeOrigin: 'session::subagent::child' });
    await child.registry.createTask('Child write');
    expect(owner.changes.map(({ scope, origin }) => ({ scope, origin }))).toEqual([
      { scope: 'session', origin: 'session' },
    ]);
    expect(child.changes.map(({ scope, origin }) => ({ scope, origin }))).toEqual([
      { scope: 'session', origin: 'session::subagent::child' },
    ]);
  });

  it('captures each committed state before a later concurrent update can replace it', async () => {
    const { registry, changes, snapshots: projected } = await announcingRegistry();
    const [first, second] = await registry.createTasks([
      { subject: 'First', executionRequired: false },
      { subject: 'Second', executionRequired: false },
    ]);
    await Promise.all([
      registry.updateTask(first.id, { status: 'completed' }),
      registry.updateTask(second.id, { status: 'blocked', statusReason: 'Waiting for input' }),
    ]);
    const snapshots = changes.map((change, index) => ({
      type: change.type,
      statuses: projected[index]!.map((item) => item.status),
    }));
    expect(snapshots).toEqual([
      { type: 'created', statuses: ['pending', 'pending'] },
      { type: 'updated', statuses: ['completed', 'pending'] },
      { type: 'updated', statuses: ['completed', 'blocked'] },
    ]);
  });

  it('requires dependencies to exist and rejects starting before verified completion', async () => {
    const registry = await createRegistry();
    await expect(registry.createTask('Broken', { blockedBy: ['task_missing'] })).rejects.toThrow(
      /dependency not found/,
    );
    const parent = await registry.createTask('Parent');
    const child = await registry.createTask('Child', { blockedBy: [parent.id] });
    await expect(registry.startExecution(child.id, { mode: 'subagent', dispatch: 'wait' })).rejects.toThrow(
      /dependencies/,
    );
  });

  it('persists execution generations, result requirements, and rejects stale results', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Produce evidence', {
      completionRequirements: [{ key: 'report', kind: 'text' }],
    });
    const first = await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: { maxToolCalls: 5, toolCalls: 2 },
    });
    await expect(
      registry.settleExecution(first.id, {
        status: 'completed',
        expectedGeneration: first.generation,
        result: { disposition: 'completed', summary: 'Missing output', outputs: {} },
      }),
    ).rejects.toThrow(/missing requirements/);
    await registry.settleExecution(first.id, {
      status: 'blocked',
      expectedGeneration: first.generation,
      result: { disposition: 'blocked', summary: 'Need another run', outputs: {} },
    });
    const second = await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: { maxToolCalls: 10, toolCalls: 0 },
    });
    expect(second.generation).toBe(2);
    expect(second.budget).toMatchObject({ maxToolCalls: 10, toolCalls: 0 });
    await expect(
      registry.appendExecutionMessage(first.id, {
        expectedGeneration: first.generation,
        kind: 'result',
        direction: 'to_parent',
        body: 'late',
      }),
    ).rejects.toThrow(/Stale/);
    await registry.settleExecution(second.id, {
      status: 'completed',
      expectedGeneration: second.generation,
      result: { disposition: 'completed', summary: 'Verified', outputs: { report: 'artifact://report' } },
    });
    await expect(registry.getTask(task.id)).resolves.toMatchObject({ status: 'completed', disposition: 'completed' });
  });

  it('keeps a child execution local budget separate from its parent consumption', async () => {
    const registry = await createRegistry();
    const parent = await registry.createTask('Parent investigation');
    const parentRun = await registry.startExecution(parent.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: {
        maxToolCalls: 1000,
        toolCalls: 800,
        maxSubagents: 12,
        subagents: 10,
        maxChildDepth: 2,
        childDepth: 1,
        deadlineAt: Date.now() + 60_000,
      },
    });
    const child = await registry.createTask('Independent review', { parentTaskId: parent.id });
    const childRun = await registry.startExecution(child.id, {
      mode: 'subagent',
      dispatch: 'wait',
      parentExecutionId: parentRun.id,
      budget: {
        maxToolCalls: 16,
        toolCalls: 0,
        maxSubagents: 0,
        subagents: 0,
        maxChildDepth: 2,
        childDepth: 2,
        deadlineAt: Date.now() + 30_000,
      },
    });
    expect(childRun.budget).toMatchObject({
      maxToolCalls: 16,
      toolCalls: 0,
      maxSubagents: 0,
      subagents: 0,
      childDepth: 2,
    });
    expect((await registry.getExecution(parentRun.id))?.budget).toMatchObject({ toolCalls: 800, subagents: 10 });
  });

  it('queues generation-bound messages with a durable cursor', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Background work');
    const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.appendExecutionMessage(execution.id, {
      expectedGeneration: execution.generation,
      kind: 'progress',
      direction: 'to_parent',
      body: 'first',
    });
    await registry.appendExecutionMessage(execution.id, {
      expectedGeneration: execution.generation,
      kind: 'decision_required',
      direction: 'to_child',
      body: 'second',
    });
    const firstPage = await registry.consumeExecutionMessages(execution.id, 0);
    expect(firstPage.messages.map((message) => message.body)).toEqual(['first', 'second']);
    expect(firstPage.cursor).toBe(2);
    await expect(registry.consumeExecutionMessages(execution.id, firstPage.cursor)).resolves.toEqual({
      messages: [],
      cursor: 2,
    });
    await registry.ackExecutionMessages(execution.id, {
      expectedGeneration: execution.generation,
      direction: 'to_child',
      throughSequence: 2,
    });
    await registry.ackExecutionMessages(execution.id, {
      expectedGeneration: execution.generation,
      direction: 'to_parent',
      throughSequence: 1,
    });
    await expect(registry.getExecution(execution.id)).resolves.toMatchObject({
      childMessageAckSequence: 2,
      parentMessageAckSequence: 1,
    });
    await expect(
      registry.ackExecutionMessages(execution.id, {
        expectedGeneration: execution.generation,
        direction: 'to_child',
        throughSequence: 1,
      }),
    ).rejects.toThrow(/monotonic/);
  });

  it('binds a frozen request reference once and accepts an exact retry', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('request binding');
    const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.bindExecutionPlanRef(execution.id, { expectedGeneration: 1, frozenPlanRef: 'request://sha256/one' });
    await expect(
      registry.bindExecutionPlanRef(execution.id, { expectedGeneration: 1, frozenPlanRef: 'request://sha256/one' }),
    ).resolves.toMatchObject({ frozenPlanRef: 'request://sha256/one' });
    await expect(
      registry.bindExecutionPlanRef(execution.id, { expectedGeneration: 1, frozenPlanRef: 'request://sha256/two' }),
    ).rejects.toThrow(/already bound/);
  });

  it('cancels the owned execution before terminalizing its task', async () => {
    const cancelled: string[] = [];
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir, {
      onCancelExecution: async (execution) => {
        cancelled.push(execution.id);
      },
    });
    const task = await registry.createTask('Cancelable');
    const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.updateTask(task.id, { status: 'cancelled' });
    expect(cancelled).toEqual([execution.id]);
    await expect(registry.getExecution(execution.id)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('does not bypass child closure or a running execution through direct completion updates', async () => {
    const registry = await createRegistry();
    const parent = await registry.createTask('Parent');
    const execution = await registry.startExecution(parent.id, { mode: 'direct' });
    await registry.createTask('Child', { parentTaskId: parent.id });
    const result = { disposition: 'completed' as const, summary: 'Claimed done', outputs: {} };
    await expect(registry.updateTask(parent.id, { status: 'completed', result })).rejects.toThrow(/has not settled/);
    await expect(
      registry.settleExecution(execution.id, {
        status: 'completed',
        expectedGeneration: execution.generation,
        result,
      }),
    ).rejects.toThrow(/unresolved child/);
  });

  it('makes exact settlement idempotent and rejects conflicting settlement or revival', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Settle once');
    const execution = await registry.startExecution(task.id, { mode: 'direct', budget: { toolCalls: 4 } });
    const settlement = {
      status: 'completed' as const,
      expectedGeneration: execution.generation,
      result: { disposition: 'completed' as const, summary: 'Done', outputs: {} },
    };
    const first = await registry.settleExecution(execution.id, settlement);
    await expect(registry.settleExecution(execution.id, settlement)).resolves.toEqual(first);
    await expect(
      registry.settleExecution(execution.id, { ...settlement, result: { ...settlement.result, summary: 'Changed' } }),
    ).rejects.toThrow(/different terminal result.*start a new execution of the same Task/);
    await expect(registry.updateExecutionStatus(execution.id, 'running', execution.generation)).rejects.toThrow(
      /cannot return/,
    );
  });

  it('keeps budget monotonic and enforces status/disposition pairs', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Strict result');
    const execution = await registry.startExecution(task.id, { mode: 'direct', budget: { toolCalls: 10 } });
    await expect(
      registry.settleExecution(execution.id, {
        status: 'failed',
        expectedGeneration: execution.generation,
        result: { disposition: 'completed', summary: 'False success', outputs: {} },
      }),
    ).rejects.toThrow(/requires blocked disposition/);
    await expect(
      registry.updateExecutionBudget(execution.id, { expectedGeneration: execution.generation, toolCalls: 9 }),
    ).rejects.toThrow(/monotonic/);
  });

  it('runs cancellation callback outside the state lock and prevents producer settlement', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
    roots.push(dir);
    let registry!: TaskRegistry;
    let settlementRejected = false;
    registry = new TaskRegistry(dir, {
      onCancelExecution: async (execution) => {
        await registry
          .settleExecution(execution.id, {
            status: 'completed',
            expectedGeneration: execution.generation,
            result: { disposition: 'completed', summary: 'Late producer', outputs: {} },
          })
          .catch(() => {
            settlementRejected = true;
          });
      },
    });
    const task = await registry.createTask('Cancel safely');
    const execution = await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.cancelTask(task.id);
    expect(settlementRejected).toBe(true);
    await expect(registry.getExecution(execution.id)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('refuses graph revision of an active downstream task and cleans references on safe deletion', async () => {
    const registry = await createRegistry();
    const upstream = await registry.createTask('Upstream', { executionRequired: false });
    const downstream = await registry.createTask('Downstream');
    await registry.updateTask(upstream.id, { addBlocks: [downstream.id] });
    await registry.updateTask(upstream.id, {
      status: 'completed',
      result: { disposition: 'completed', summary: 'ready', outputs: {} },
    });
    await registry.startExecution(downstream.id, { mode: 'direct' });
    const another = await registry.createTask('Another');
    await expect(registry.updateTask(another.id, { addBlocks: [downstream.id] })).rejects.toThrow(/active task/);
    await registry.cancelTask(downstream.id);
    await registry.deleteTask(upstream.id);
    await expect(registry.getTask(downstream.id)).resolves.toMatchObject({ blockedBy: [] });
  });

  it('lets a completed task run again, keeps its definition fixed, and retries from blocked', async () => {
    const registry = await createRegistry();
    const completed = await registry.createTask('Completed');
    const completedRun = await registry.startExecution(completed.id, { mode: 'direct' });
    await registry.settleExecution(completedRun.id, {
      status: 'completed',
      expectedGeneration: 1,
      result: { disposition: 'completed', summary: 'Done', outputs: {} },
    });
    await expect(registry.updateTask(completed.id, { status: 'pending' })).rejects.toThrow(/Terminal task/);
    const followUp = await registry.createTask('Follow-up', { blockedBy: [completed.id] });
    await expect(registry.startExecution(followUp.id, { mode: 'direct' })).resolves.toMatchObject({ generation: 1 });
    await expect(
      registry.startExecution(completed.id, {
        mode: 'direct',
        resumeCancelled: true,
        frozenPlanRef: 'turn:new:generation:1',
      }),
    ).rejects.toThrow(/cancelled Task/);
    await expect(registry.startExecution(completed.id, { mode: 'direct' })).resolves.toMatchObject({
      taskId: completed.id,
      generation: 2,
    });
    const blocked = await registry.createTask('Retryable');
    const first = await registry.startExecution(blocked.id, { mode: 'direct' });
    await registry.settleExecution(first.id, {
      status: 'blocked',
      expectedGeneration: 1,
      result: { disposition: 'blocked', summary: 'Retry', outputs: {} },
    });
    await expect(registry.startExecution(blocked.id, { mode: 'direct' })).resolves.toMatchObject({ generation: 2 });
  });

  it('explicitly resumes a joined cancelled task in a later turn without changing its ledger or old result', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Continue the same investigation');
    const deadlineAt = Date.now() + 60_000;
    const root = await registry.updateRootBudget('root-resume', {
      maxToolCalls: 20,
      toolCalls: 7,
      maxSubagents: 3,
      subagents: 1,
      maxChildDepth: 1,
      startedAt: Date.now(),
      deadlineAt,
    });
    const first = await registry.startExecution(task.id, {
      mode: 'direct',
      rootBudgetId: root.id,
      frozenPlanRef: 'turn:first:generation:1',
      budget: { maxToolCalls: 20, toolCalls: 7, maxSubagents: 3, subagents: 1, deadlineAt },
    });
    await registry.cancelTask(task.id);
    const cancelled = await registry.getExecution(first.id);
    await expect(
      registry.startExecution(task.id, { mode: 'direct', frozenPlanRef: 'turn:next:generation:1' }),
    ).rejects.toThrow(/is cancelled\. A cancelled Task does not run again in this turn/);
    await expect(
      registry.startExecution(task.id, { mode: 'direct', resumeCancelled: true, frozenPlanRef: first.frozenPlanRef }),
    ).rejects.toThrow(/later turn/);
    await expect(
      registry.startExecution(task.id, {
        mode: 'subagent',
        dispatch: 'wait',
        resumeCancelled: true,
        frozenPlanRef: 'turn:next:generation:1',
      }),
    ).rejects.toThrow(/owning direct turn/);
    const second = await registry.startExecution(task.id, {
      mode: 'direct',
      resumeCancelled: true,
      frozenPlanRef: 'turn:next:generation:1',
      budget: { maxToolCalls: 100, toolCalls: 0, subagents: 0, deadlineAt: Date.now() + 120_000 },
    });
    expect(second).toMatchObject({
      taskId: task.id,
      taskRevision: first.taskRevision,
      generation: 2,
      status: 'running',
      budget: { maxToolCalls: 100, toolCalls: 0, subagents: 0 },
    });
    expect(await registry.getExecution(first.id)).toEqual(cancelled);
    expect(second.rootBudgetId).toBe(root.id);
    expect(await registry.getRootBudget(root.id)).toEqual(root);
    expect((await registry.listTasks()).map((value) => value.id)).toEqual([task.id]);
    await expect(
      registry.settleExecution(first.id, {
        status: 'completed',
        expectedGeneration: 1,
        result: { disposition: 'completed', summary: 'Late old producer', outputs: {} },
      }),
    ).rejects.toThrow(/Stale/);
  });

  it('does not explicitly resume cancellation before its producer joins', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
    roots.push(dir);
    let joined!: () => void;
    let entered!: () => void;
    const producerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const producerJoined = new Promise<void>((resolve) => {
      joined = resolve;
    });
    const registry = new TaskRegistry(dir, {
      onCancelExecution: async () => {
        entered();
        await producerJoined;
      },
    });
    const task = await registry.createTask('Cancellation still pending');
    await registry.startExecution(task.id, { mode: 'direct', frozenPlanRef: 'turn:first:generation:1' });
    const cancellation = registry.cancelTask(task.id);
    await producerEntered;
    try {
      await expect(
        registry.startExecution(task.id, {
          mode: 'direct',
          resumeCancelled: true,
          frozenPlanRef: 'turn:next:generation:1',
        }),
      ).rejects.toThrow(/cancellation is in progress/);
    } finally {
      joined();
      await cancellation;
    }
  });

  it('admits only one explicit continuation and cannot use it to reset an exhausted root', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('One resumed producer');
    const root = await registry.updateRootBudget('resume-cap', {
      toolCalls: 4,
      maxToolCalls: 5,
      subagents: 0,
      maxSubagents: 1,
      maxChildDepth: 1,
      startedAt: Date.now(),
      deadlineAt: Date.now() + 60_000,
    });
    await registry.startExecution(task.id, {
      mode: 'direct',
      rootBudgetId: root.id,
      frozenPlanRef: 'turn:old:generation:1',
    });
    await registry.cancelTask(task.id);
    const options = { mode: 'direct' as const, resumeCancelled: true, frozenPlanRef: 'turn:new:generation:1' };
    const attempts = await Promise.allSettled([
      registry.startExecution(task.id, options),
      registry.startExecution(task.id, options),
    ]);
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await registry.listExecutions(task.id)).toHaveLength(2);
    await registry.cancelTask(task.id);
    await registry.updateRootBudget(root.id, { ...root, toolCalls: 5 });
    await expect(
      registry.startExecution(task.id, {
        ...options,
        frozenPlanRef: 'turn:another:generation:1',
        budget: { toolCalls: 0, maxToolCalls: 100 },
      }),
    ).rejects.toThrow(/Root Task budget is exhausted/);
    expect(await registry.listExecutions(task.id)).toHaveLength(2);
  });

  it('rejects invalid or exhausted execution budgets', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Budgeted');
    await expect(
      registry.startExecution(task.id, { mode: 'direct', budget: { maxToolCalls: 5, toolCalls: 6 } }),
    ).rejects.toThrow(/exhausted/);
    await expect(
      registry.startExecution(task.id, { mode: 'direct', budget: { deadlineAt: Date.now() - 1 } }),
    ).rejects.toThrow(/expired/);
  });

  it('records final usage and settles a running execution after its wall deadline', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Timed review');
    const deadlineAt = Date.now() + 60_000;
    const execution = await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: { maxToolCalls: 8, deadlineAt },
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deadlineAt + 1);
    try {
      const accounted = await registry.updateExecutionBudget(execution.id, {
        expectedGeneration: execution.generation,
        toolCalls: 6,
        deadlineAt,
      });
      expect(accounted.budget).toMatchObject({ toolCalls: 6, deadlineAt });
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'failed',
        result: { disposition: 'blocked', summary: 'POLICY_LIMIT_EXCEEDED: maxWallTimeMs', outputs: {} },
      });
      expect(await registry.getTask(task.id)).toMatchObject({ status: 'blocked' });
      await expect(
        registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait', budget: { deadlineAt } }),
      ).rejects.toThrow(/expired|exhausted/);
      // The retry's own deadline starts it fresh; the spent deadline and consumption stay on the settled execution.
      const retry = await registry.startExecution(task.id, {
        mode: 'subagent',
        dispatch: 'wait',
        budget: { deadlineAt: deadlineAt + 60_000 },
      });
      expect(retry).toMatchObject({ generation: 2, budget: { toolCalls: 0, deadlineAt: deadlineAt + 60_000 } });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps completed task semantics and dependency proof immutable', async () => {
    const registry = await createRegistry();
    const upstream = await registry.createTask('upstream', {
      completionRequirements: [{ key: 'artifact', kind: 'text' }],
    });
    const downstream = await registry.createTask('downstream', { blockedBy: [upstream.id] });
    const run = await registry.startExecution(upstream.id, { mode: 'direct' });
    await registry.settleExecution(run.id, {
      expectedGeneration: run.generation,
      status: 'completed',
      result: { disposition: 'completed', summary: 'done', outputs: { artifact: 'artifact://one' } },
    });
    expect(await registry.canStart(downstream.id)).toBe(true);
    await expect(
      registry.updateTask(upstream.id, { completionRequirements: [{ key: 'new-artifact', kind: 'text' }] }),
    ).rejects.toThrow('Completed Task definitions cannot change');
    expect(await registry.canStart(downstream.id)).toBe(true);
  });

  it('does not interrupt executions owned by this runtime instance', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('live');
    const execution = await registry.startExecution(task.id, { mode: 'direct' });
    expect(await registry.reconcileInterruptedExecutions()).toEqual([]);
    expect(await registry.getExecution(execution.id)).toMatchObject({ status: 'running' });
  });

  it('rejects completed results that admit missing requirements or unsuccessful children', async () => {
    const registry = await createRegistry();
    const parent = await registry.createTask('parent');
    const child = await registry.createTask('child', { parentTaskId: parent.id });
    const childRun = await registry.startExecution(child.id, { mode: 'direct' });
    await registry.settleExecution(childRun.id, {
      expectedGeneration: 1,
      status: 'cancelled',
      result: { disposition: 'cancelled', summary: 'cancelled', outputs: {} },
    });
    const parentRun = await registry.startExecution(parent.id, { mode: 'direct' });
    await expect(
      registry.settleExecution(parentRun.id, {
        expectedGeneration: 1,
        status: 'completed',
        result: { disposition: 'completed', summary: 'incorrect', outputs: {}, missingRequirements: ['child'] },
      }),
    ).rejects.toThrow(/missing requirements/);
  });

  it('fails closed without a managed cancellation owner and recursively joins descendants', async () => {
    const noOwner = await createRegistry();
    const orphan = await noOwner.createTask('Managed');
    await noOwner.startExecution(orphan.id, { mode: 'subagent', dispatch: 'wait' });
    await expect(noOwner.cancelTask(orphan.id)).rejects.toThrow(/abort-and-join owner/);

    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
    roots.push(dir);
    const cancelled: string[] = [];
    const registry = new TaskRegistry(dir, {
      onCancelExecution: async (execution) => {
        cancelled.push(execution.taskId);
      },
    });
    const parent = await registry.createTask('Parent');
    const child = await registry.createTask('Child', { parentTaskId: parent.id });
    await registry.startExecution(parent.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.startExecution(child.id, { mode: 'subagent', dispatch: 'wait' });
    await registry.cancelTask(parent.id);
    expect(cancelled).toEqual([child.id, parent.id]);
    await expect(registry.getTask(child.id)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('accepts an independently settled cancelled result during cancellation join', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
    roots.push(dir);
    let registry!: TaskRegistry;
    registry = new TaskRegistry(dir, {
      onCancelExecution: async (execution) => {
        await registry.settleExecution(execution.id, {
          status: 'cancelled',
          expectedGeneration: execution.generation,
          result: { disposition: 'cancelled', summary: 'Producer observed abort.', outputs: {} },
        });
      },
    });
    const task = await registry.createTask('Race');
    await registry.startExecution(task.id, { mode: 'subagent', dispatch: 'wait' });
    await expect(registry.cancelTask(task.id)).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('requires result references and hashes together', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Referenced result');
    const execution = await registry.startExecution(task.id, { mode: 'direct' });
    await expect(
      registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'completed',
        result: {
          disposition: 'completed',
          summary: 'done',
          outputs: {},
          resultRef: 'session://tool-outputs/result.json',
        },
      }),
    ).rejects.toThrow(/reference and hash/);
  });

  it('persists narrower budget ceilings and rejects restart widening', async () => {
    const registry = await createRegistry();
    const task = await registry.createTask('Narrow budget');
    const execution = await registry.startExecution(task.id, {
      mode: 'subagent',
      dispatch: 'wait',
      budget: { maxToolCalls: 10, maxSubagents: 4, maxChildDepth: 3, deadlineAt: Date.now() + 60_000 },
    });
    const narrowed = await registry.updateExecutionBudget(execution.id, {
      expectedGeneration: execution.generation,
      toolCalls: 2,
      maxToolCalls: 5,
      maxSubagents: 2,
      maxChildDepth: 2,
      deadlineAt: execution.budget.deadlineAt! - 1_000,
    });
    expect(narrowed.budget).toMatchObject({ toolCalls: 2, maxToolCalls: 5, maxSubagents: 2, maxChildDepth: 2 });
    await expect(
      registry.updateExecutionBudget(execution.id, {
        expectedGeneration: execution.generation,
        maxToolCalls: 6,
      }),
    ).rejects.toThrow(/only be narrowed/);
  });

  it('shares one monotonic root budget across sibling executions', async () => {
    const registry = await createRegistry();
    const deadlineAt = Date.now() + 60_000;
    const root = await registry.updateRootBudget('policy:100', {
      toolCalls: 1,
      subagents: 1,
      maxToolCalls: 8,
      maxSubagents: 4,
      maxChildDepth: 3,
      deadlineAt,
      startedAt: 100,
    });
    const firstTask = await registry.createTask('First sibling');
    const secondTask = await registry.createTask('Second sibling');
    const first = await registry.startExecution(firstTask.id, {
      mode: 'subagent',
      dispatch: 'wait',
      rootBudgetId: root.id,
    });
    const second = await registry.startExecution(secondTask.id, {
      mode: 'subagent',
      dispatch: 'wait',
      rootBudgetId: root.id,
    });
    expect(first.rootBudgetId).toBe(second.rootBudgetId);

    const advanced = await registry.updateRootBudget(root.id, {
      toolCalls: 5,
      subagents: 2,
      maxToolCalls: 7,
      maxSubagents: 3,
      maxChildDepth: 2,
      deadlineAt: deadlineAt - 1_000,
      startedAt: 100,
    });
    const stale = await registry.updateRootBudget(root.id, {
      toolCalls: 2,
      subagents: 1,
      maxToolCalls: 8,
      maxSubagents: 4,
      maxChildDepth: 3,
      deadlineAt,
      startedAt: 200,
    });
    expect(stale).toMatchObject({
      toolCalls: 5,
      subagents: 2,
      maxToolCalls: 7,
      maxSubagents: 3,
      maxChildDepth: 2,
      deadlineAt: deadlineAt - 1_000,
      startedAt: 100,
    });
    expect(advanced.id).toBe(root.id);
    await registry.settleExecution(first.id, {
      expectedGeneration: first.generation,
      status: 'blocked',
      result: { disposition: 'blocked', summary: 'retry required', outputs: {} },
    });
    const unrelated = await registry.updateRootBudget('policy:other', {
      toolCalls: 0,
      subagents: 0,
      maxToolCalls: 20,
      maxSubagents: 5,
      maxChildDepth: 4,
      deadlineAt,
      startedAt: 200,
    });
    const retry = await registry.startExecution(firstTask.id, {
      mode: 'subagent',
      dispatch: 'wait',
      rootBudgetId: unrelated.id,
    });
    expect(retry.rootBudgetId).toBe(unrelated.id);
    const childTask = await registry.createTask('Delegated child');
    const child = await registry.startExecution(childTask.id, {
      mode: 'subagent',
      dispatch: 'wait',
      parentExecutionId: second.id,
    });
    expect(child.rootBudgetId).toBe(root.id);
  });
});

it('checks each completed Task once when projecting a chain of dependent Tasks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-tasks-'));
  roots.push(dir);
  let validations = 0;
  const registry = new TaskRegistry(
    new FileTaskStore(dir, {
      changeScope: 'session',
      validateResultRef: async () => {
        validations += 1;
        return true;
      },
    }),
  );
  let previous: string | undefined;
  for (let index = 0; index < 12; index += 1) {
    const [task] = await registry.createTasks([{ subject: `step ${index}`, blockedBy: previous ? [previous] : [] }]);
    const execution = await registry.startExecution(task!.id, { mode: 'direct' });
    await registry.settleExecution(execution.id, {
      expectedGeneration: execution.generation,
      status: 'completed',
      result: { disposition: 'completed', summary: 'done', outputs: {} },
    });
    previous = task!.id;
  }
  validations = 0;
  const { tasks } = await registry.readConsistentSnapshot();
  expect(tasks.every((task) => task.status === 'completed')).toBe(true);
  expect(validations).toBe(12);
});
