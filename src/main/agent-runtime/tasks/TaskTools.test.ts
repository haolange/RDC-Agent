import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { toolToDefinition } from '../agent/AgentTool';
import { TaskRegistry } from './TaskRegistry';
import { FileTaskStore } from './TaskStore';
import { createTaskTools } from './TaskTools';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

const RESULT_URI = 'session://tool-outputs/result.json';
/** A store whose host resolves the one saved result and nothing else. */
const resolvingStore = (dir: string) =>
  new FileTaskStore(dir, { reviewArtifactHash: async (uri) => (uri === RESULT_URI ? 'a'.repeat(64) : null) });

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === 'text' ? (first.text ?? '') : '';
}

describe('TaskTools', () => {
  it('keeps the user wording on a continued Task without converting a planning estimate to a resource limit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(resolvingStore(dir));
    const description = '用户说「最多替换两次」。预计另外取样四次。';
    const task = await registry.createTask('Investigate', { description });
    const update = createTaskTools(registry).find((tool) => tool.name === 'task_update')!;
    await update.execute('start', { taskId: task.id, status: 'in_progress' });
    await update.execute('wait', { taskId: task.id, status: 'blocked', statusReason: 'Wait for capture' });
    await update.execute('resume', { taskId: task.id, status: 'in_progress' });
    const reopened = new TaskRegistry(resolvingStore(dir));
    const get = createTaskTools(reopened).find((tool) => tool.name === 'task_get')!;
    expect(textOf(await get.execute('read-resumed', { taskId: task.id }))).toContain(description);
    const resumed = await reopened.getTask(task.id);
    expect(resumed?.description).toBe(description);
    const execution = await registry.getExecution(resumed!.currentExecutionId!);
    expect(execution?.generation).toBe(2);
    expect(execution?.budget?.maxToolCalls).toBeUndefined();
  });
  it('does not acknowledge a result without settling its execution', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(resolvingStore(dir));
    const task = await registry.createTask('Investigate before review');
    const update = createTaskTools(registry).find((tool) => tool.name === 'task_update')!;
    const result = {
      disposition: 'partial' as const,
      summary: 'Observed a limited result',
      outputs: { investigation: 'partial evidence' },
      resultRef: RESULT_URI,
    };

    await update.execute('start', { taskId: task.id, status: 'in_progress' });
    const firstId = (await registry.getTask(task.id))!.currentExecutionId!;
    const deadline = Date.now() + 60_000;
    await registry.updateExecutionBudget(firstId, {
      expectedGeneration: 1,
      toolCalls: 4,
      maxToolCalls: 10,
      deadlineAt: deadline,
    });
    await expect(
      update.execute('result-alone-running', { taskId: task.id, result: { ...result, disposition: 'cancelled' } }),
    ).rejects.toThrow('disposition');
    await expect(registry.updateTask(task.id, { result: { ...result, resultHash: 'a'.repeat(64) } })).rejects.toThrow(
      'execution',
    );
    expect(await registry.getExecution(firstId)).toMatchObject({ status: 'running' });
    expect((await registry.getTask(task.id))?.disposition).toBeUndefined();
    const pending = await registry.createTask('Not started');
    await expect(
      update.execute('start-with-result', { taskId: pending.id, status: 'in_progress', result }),
    ).rejects.toThrow('result must accompany');
    expect((await registry.getTask(pending.id))?.status).toBe('pending');

    await update.execute('blocked', { taskId: task.id, status: 'blocked', statusReason: 'Evidence still missing' });
    await expect(update.execute('result-alone-settled', { taskId: task.id, result })).rejects.toThrow(
      'already settled with a different terminal result',
    );
    expect(await registry.getTask(task.id)).toMatchObject({ status: 'blocked', disposition: 'blocked' });
    expect(await registry.getExecution(firstId)).toMatchObject({
      status: 'blocked',
      result: { summary: 'Evidence still missing' },
    });

    await update.execute('resume', { taskId: task.id, status: 'in_progress' });
    const resumedId = (await registry.getTask(task.id))!.currentExecutionId!;
    const dependent = await registry.createTask('Follow-up work', { blockedBy: [task.id] });
    const settledPartial = await update.execute('settle-partial', { taskId: task.id, status: 'partial', result });
    expect(await registry.getExecution(resumedId)).toMatchObject({
      generation: 2,
      status: 'partial',
      result: { ...result, resultHash: 'a'.repeat(64) },
      budget: { toolCalls: 0, maxToolCalls: 10 },
    });
    expect((await registry.getExecution(resumedId))?.budget.deadlineAt).toBeUndefined();
    expect(await registry.getTask(task.id)).toMatchObject({ status: 'partial', disposition: 'partial' });
    expect((settledPartial.details as { unblocked: string[] }).unblocked).toEqual([dependent.id]);
  });

  it('binds the host-read hash of a result URI and keeps the Task active for a reference naming no result', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(resolvingStore(dir));
    const task = await registry.createTask('Produce reviewable result');
    const update = createTaskTools(registry).find((tool) => tool.name === 'task_update')!;
    await update.execute('start', { taskId: task.id, status: 'in_progress' });
    const result = {
      disposition: 'completed',
      summary: 'Result prepared',
      outputs: { result: 'actual result' },
      resultRef: 'reports/result.md',
    };
    await expect(update.execute('invalid', { taskId: task.id, status: 'completed', result })).rejects.toThrow(
      'names no current session result',
    );
    expect((await registry.getTask(task.id))?.status).toBe('in_progress');
    await update.execute('corrected', {
      taskId: task.id,
      status: 'completed',
      result: { ...result, resultRef: RESULT_URI },
    });
    expect((await registry.getTask(task.id))?.status).toBe('completed');
    const execution = await registry.getExecution((await registry.getTask(task.id))!.currentExecutionId!);
    expect(execution?.result).toMatchObject({ resultRef: RESULT_URI, resultHash: 'a'.repeat(64) });
  });

  it('explains and preserves dependencies between tasks created in the same batch', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const byName = Object.fromEntries(createTaskTools(registry).map((tool) => [tool.name, tool]));
    const created = await byName.task_create!.execute('batch', {
      tasks: [{ subject: 'Collect evidence' }, { subject: 'Review evidence' }],
    });
    const [sourceId, reviewId] = (created.details as { ids: string[] }).ids;
    expect(textOf(created)).toContain('task_update');
    expect(textOf(created)).toContain('addBlockedBy');
    expect(textOf(created)).toContain('independentOfTaskIds');
    const linked = await byName.task_update!.execute('link', {
      taskId: reviewId,
      addBlockedBy: [sourceId],
      executionRequirements: { mode: 'subagent', profileId: 'verifier', independentOfTaskIds: [sourceId] },
    });
    expect(textOf(linked)).toContain('subagent(taskId)');
    expect(textOf(linked)).not.toContain('status=in_progress');
    const review = (await registry.getTask(reviewId!))!;
    expect(review.blockedBy).toEqual([sourceId]);
    expect(review.executionRequirements?.independentOfTaskIds).toEqual([sourceId]);
    expect(await registry.canStart(reviewId!)).toBe(false);
  });

  it('executes all five task tools', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const tools = createTaskTools(registry);
    expect(tools.map((tool) => tool.name)).toEqual([
      'task_create',
      'task_update',
      'task_get',
      'task_list',
      'task_stop',
    ]);

    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    const created = await byName.task_create!.execute('c1', {
      tasks: [{ subject: 'Ship feature', description: 'End-to-end' }],
    });
    expect(textOf(created)).toContain('Created');
    const taskId = (created.details as { ids: string[] }).ids[0]!;
    // The session number the rail and transcript show comes first; the ID the tools take follows it.
    expect(textOf(created)).toContain(`Created #1 ${taskId}: Ship feature [pending]`);
    expect(textOf(created)).toContain('status=in_progress');

    const listed = await byName.task_list!.execute('l1', {});
    expect(textOf(listed)).toContain(`#1 ${taskId}: Ship feature`);
    expect((listed.details as { count: number }).count).toBe(1);

    const got = await byName.task_get!.execute('g1', { taskId });
    expect(textOf(got)).toContain('Ship feature');
    expect((got.details as { found: boolean }).found).toBe(true);

    const updated = await byName.task_update!.execute('u1', {
      taskId,
      status: 'in_progress',
    });
    expect(textOf(updated)).toContain('in_progress');

    const stopped = await byName.task_stop!.execute('s1', { taskId });
    expect(textOf(stopped)).toContain('Stopped');
    expect((await registry.getTask(taskId))?.status).toBe('cancelled');
    expect(byName.task_stop!.description).toContain('wait for managed producers to stop');
  });

  it('creates a durable parent-child Task relationship through the tool surface', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const create = createTaskTools(registry).find((tool) => tool.name === 'task_create')!;
    const parent = await create.execute('parent', { tasks: [{ subject: 'Parent' }] });
    const parentTaskId = (parent.details as { ids: string[] }).ids[0]!;
    const child = await create.execute('child', { tasks: [{ subject: 'Child', parentTaskId }] });
    const childTaskId = (child.details as { ids: string[] }).ids[0]!;
    await expect(registry.getTask(childTaskId)).resolves.toMatchObject({ parentTaskId });
  });

  it('refuses premature settlement without starting work and accepts a separate start and result', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const task = await registry.createTask('Rule violation');
    const update = createTaskTools(registry).find((tool) => tool.name === 'task_update')!;
    await expect(update.execute('unstarted', { taskId: task.id, status: 'completed' })).rejects.toMatchObject({
      code: 'TASK_STATE_INVALID',
    });
    expect(await registry.listExecutions(task.id)).toEqual([]);
    const result = { disposition: 'completed', summary: 'Done', outputs: {} };
    await expect(
      update.execute('implicit', { taskId: task.id, result: { ...result, resultRef: 'unsaved answer' } }),
    ).rejects.toThrow('status=in_progress');
    await update.execute('start', { taskId: task.id, status: 'in_progress' });
    await update.execute('finish', { taskId: task.id, result });
    expect(await registry.listExecutions(task.id)).toMatchObject([{ status: 'completed', generation: 1 }]);
    await expect(update.execute('missing', { taskId: 'no-such-task', status: 'in_progress' })).rejects.toMatchObject({
      code: 'TASK_NOT_FOUND',
    });
  });

  it('requires an explicit continuation flag and a later host turn to resume the same cancelled goal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const task = await registry.createTask('Resume without a replacement Task');
    let turn = 'turn:first:generation:1';
    const update = createTaskTools(registry, { startOptions: () => ({ frozenPlanRef: turn }) })[1]!;
    await update.execute('start', { taskId: task.id, status: 'in_progress' });
    await registry.cancelTask(task.id);
    await expect(
      update.execute('same-turn', { taskId: task.id, status: 'in_progress', resumeCancelled: true }),
    ).rejects.toThrow(/later turn/);
    turn = 'turn:next:generation:1';
    await expect(update.execute('implicit', { taskId: task.id, status: 'in_progress' })).rejects.toThrow(
      /A cancelled Task does not run again in this turn/,
    );
    await expect(
      update.execute('invalid', { taskId: task.id, status: 'pending', resumeCancelled: true }),
    ).rejects.toThrow(/status=in_progress/);
    await expect(
      update.execute('invalid-type', { taskId: task.id, status: 'in_progress', resumeCancelled: 'true' }),
    ).rejects.toThrow(/boolean/);
    await update.execute('resume', { taskId: task.id, status: 'in_progress', resumeCancelled: true });
    expect(await registry.listExecutions(task.id)).toMatchObject([
      { status: 'cancelled', generation: 1 },
      { status: 'running', generation: 2 },
    ]);
    expect(await registry.listTasks()).toHaveLength(1);
  });

  it('binds tool-created Tasks to the current turn without exposing an agent-provided owner', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const creationTurnRef = 'turn:stopped:generation:1';
    const create = createTaskTools(registry, { getCreationTurnRef: () => creationTurnRef }).find(
      (tool) => tool.name === 'task_create',
    )!;
    const result = await create.execute('c1', { tasks: [{ subject: 'Only this turn' }] });
    const taskId = (result.details as { ids: string[] }).ids[0]!;
    await expect(registry.getTask(taskId)).resolves.toMatchObject({ creationTurnRef });
  });

  it('does not let a delegated scope resume a cancelled descendant', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
    roots.push(dir);
    const registry = new TaskRegistry(dir);
    const parent = await registry.createTask('Parent');
    const child = await registry.createTask('Child', { parentTaskId: parent.id });
    await registry.startExecution(child.id, { mode: 'direct', frozenPlanRef: 'turn:old:generation:1' });
    await registry.cancelTask(child.id);
    const update = createTaskTools(registry, {
      scopeRootTaskId: parent.id,
      startOptions: () => ({ frozenPlanRef: 'turn:new:generation:1' }),
    })[1]!;
    await expect(
      update.execute('resume', { taskId: child.id, status: 'in_progress', resumeCancelled: true }),
    ).rejects.toThrow(/non-delegated turn/);
    expect(await registry.listExecutions(child.id)).toHaveLength(1);
  });

  describe('answers the program already holds', () => {
    const open = async (store: (dir: string) => FileTaskStore = resolvingStore) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'rdc-task-tools-'));
      roots.push(dir);
      const registry = new TaskRegistry(store(dir));
      const tools = createTaskTools(registry);
      const tool = (name: string) => tools.find((item) => item.name === name)!;
      return { registry, update: tool('task_update'), get: tool('task_get'), list: tool('task_list') };
    };

    it('takes the status from the result disposition, joins list outputs and says so', async () => {
      const { registry, update } = await open();
      const task = await registry.createTask('Produce');
      await update.execute('start', { taskId: task.id, status: 'in_progress' });
      const outcome = await update.execute('settle', {
        taskId: task.id,
        result: { disposition: 'completed', summary: 'Done', outputs: { ids: ['a', 'b'] } },
      });
      expect(textOf(outcome)).toContain('status was taken from result.disposition: completed');
      expect(textOf(outcome)).toContain('result.outputs.ids was a list of strings and was joined with ", "');
      const execution = await registry.getExecution((await registry.getTask(task.id))!.currentExecutionId!);
      expect(execution).toMatchObject({ status: 'completed', result: { outputs: { ids: 'a, b' } } });
    });

    it('treats repeating the current status as nothing to change', async () => {
      const { registry, update } = await open();
      const task = await registry.createTask('Repeat');
      await update.execute('start', { taskId: task.id, status: 'in_progress' });
      const again = await update.execute('again', { taskId: task.id, status: 'in_progress' });
      expect(textOf(again)).toContain('already in_progress; nothing changed');
      expect((await registry.getTask(task.id))?.executionIds).toHaveLength(1);
    });

    it('advertises cancellation only as a status and never drops a supplied result', async () => {
      const { registry, update } = await open();
      const props = toolToDefinition(update).parameters.properties!;
      expect(props.status.enum).toContain('cancelled');
      expect(props.result.properties!.disposition.enum).toEqual(['completed', 'partial', 'blocked']);
      const task = await registry.createTask('Not started');
      const result = { disposition: 'blocked', summary: 'Missing device', outputs: {} };
      await expect(update.execute('conflict', { taskId: task.id, status: 'completed', result })).rejects.toThrow(
        'matching status',
      );
      await expect(update.execute('block', { taskId: task.id, result })).rejects.toThrow('statusReason');
      expect(await registry.getTask(task.id)).toMatchObject({ status: 'pending', executionIds: [] });
    });

    it('keeps the same direct execution open when an inline answer is mistaken for a saved reference', async () => {
      const { registry, update } = await open();
      const task = await registry.createTask('Calculate', {
        completionRequirements: [{ key: 'answer', kind: 'text' }],
      });
      const taskId = task.id;
      const started = await update.execute('start', { taskId, status: 'in_progress' });
      expect(textOf(started)).toContain('["answer"] in result.outputs');
      const result = { disposition: 'completed', summary: 'Calculated', outputs: { answer: '126' } };
      await expect(
        update.execute('wrong', { taskId, result: { ...result, resultRef: 'calc 18×7: 126' } }),
      ).rejects.toThrow('omit resultRef');
      expect((await registry.getTask(taskId))?.status).toBe('in_progress');
      await update.execute('correct', { taskId, result });
      expect(await registry.listExecutions(taskId)).toMatchObject([{ generation: 1, status: 'completed', result }]);
    });

    it('only suggests delegation for a pending Task assigned to an Agent', async () => {
      const { registry, update } = await open();
      const create = createTaskTools(registry).find((tool) => tool.name === 'task_create')!;
      const created = await create.execute('delegate', {
        tasks: [{ subject: 'Check source', executionRequirements: { mode: 'subagent', profileId: 'researcher' } }],
      });
      expect(textOf(created)).toContain('subagent(taskId)');
      expect(textOf(created)).not.toContain('status=in_progress');
      const taskId = (created.details as { ids: string[] }).ids[0]!;
      await expect(update.execute('premature', { taskId, status: 'completed' })).rejects.toThrow('subagent(taskId)');
      await expect(update.execute('direct', { taskId, status: 'in_progress' })).rejects.toMatchObject({
        code: 'TASK_EXECUTION_REQUIREMENTS',
      });
      expect(await registry.listExecutions(taskId)).toEqual([]);
    });

    it('blocks a Task that never started with its reason and without an execution', async () => {
      const { registry, update } = await open();
      const task = await registry.createTask('Never started');
      const outcome = await update.execute('block', { taskId: task.id, status: 'blocked', statusReason: 'No device' });
      expect(textOf(outcome)).toContain('blocked without an execution');
      expect(await registry.getTask(task.id)).toMatchObject({
        status: 'blocked',
        statusReason: 'No device',
        executionIds: [],
      });
    });

    it('merges a partial executionRequirements update into the Task requirements', async () => {
      const { registry, update } = await open();
      const source = await registry.createTask('Source');
      const review = await registry.createTask('Review', {
        executionRequirements: {
          mode: 'subagent',
          profileId: 'skeptic',
          requiredSkillIds: ['review'],
          independentOfTaskIds: [],
        },
      });
      await update.execute('bind', {
        taskId: review.id,
        executionRequirements: { independentOfTaskIds: [source.id] },
      });
      expect((await registry.getTask(review.id))?.executionRequirements).toEqual({
        mode: 'subagent',
        profileId: 'skeptic',
        requiredSkillIds: ['review'],
        independentOfTaskIds: [source.id],
      });
      await expect(
        update.execute('bind-missing', {
          taskId: review.id,
          executionRequirements: { independentOfTaskIds: ['task_gone'] },
        }),
      ).rejects.toThrow('Independent source Task task_gone does not exist');
    });

    it('resolves a record id or an older version to the one current result and lists candidates otherwise', async () => {
      const current = 'session://investigation/records/invart-2.json';
      const store = (dir: string) =>
        new FileTaskStore(dir, {
          reviewArtifactHash: async (uri) => (uri === current ? 'b'.repeat(64) : null),
          currentResultCandidates: async (ref) =>
            ref === 'claim-1'
              ? [current]
              : ref === 'claim-2'
                ? [current, 'session://investigation/records/other.json']
                : [],
        });
      const { registry, update } = await open(store);
      const task = await registry.createTask('Claim work');
      await update.execute('start', { taskId: task.id, status: 'in_progress' });
      await expect(
        update.execute('ambiguous', {
          taskId: task.id,
          result: { disposition: 'completed', summary: 'Done', outputs: {}, resultRef: 'claim-2' },
        }),
      ).rejects.toThrow('names several current session results: session://investigation/records/invart-2.json');
      const outcome = await update.execute('resolved', {
        taskId: task.id,
        result: { disposition: 'completed', summary: 'Done', outputs: {}, resultRef: 'claim-1' },
      });
      expect(textOf(outcome)).toContain(`resolved to ${current}`);
      const execution = await registry.getExecution((await registry.getTask(task.id))!.currentExecutionId!);
      expect(execution?.result).toMatchObject({ resultRef: current, resultHash: 'b'.repeat(64) });
    });

    it('lets a parent complete past a cancelled child and drops a prerequisite edge on request', async () => {
      const { registry, update } = await open();
      const parent = await registry.createTask('Parent', { executionRequired: false });
      const child = await registry.createTask('Child', { parentTaskId: parent.id });
      await registry.cancelTask(child.id, 'Not needed');
      const downstream = await registry.createTask('Downstream', { blockedBy: [child.id] });
      await expect(registry.updateTask(parent.id, { status: 'completed' })).resolves.toMatchObject({
        status: 'completed',
      });
      await expect(registry.startExecution(downstream.id, { mode: 'direct' })).rejects.toThrow(
        `Task ${child.id} (Child) is cancelled; drop the edge with task_update removeBlockedBy`,
      );
      await update.execute('drop', { taskId: downstream.id, removeBlockedBy: [child.id] });
      expect(await registry.getTask(downstream.id)).toMatchObject({ blockedBy: [] });
      expect((await registry.getTask(child.id))?.blocks).toEqual([]);
      await expect(
        update.execute('drop-again', { taskId: downstream.id, removeBlockedBy: [child.id] }),
      ).rejects.toThrow('is not blocked by');
    });

    it('returns the same projection from task_get and task_list for a Task whose completion no longer holds', async () => {
      const { registry, get, list } = await open();
      const task = await registry.createTask('Stale', { executionRequired: false });
      await registry.updateTask(task.id, { status: 'completed' });
      const child = await registry.createTask('Late child', { executionRequired: false });
      const store = (registry as unknown as { store: FileTaskStore }).store;
      const record = (await store.loadTask(child.id))!;
      record.parentTaskId = task.id;
      await store.saveTask(record);
      const read = JSON.parse(textOf(await get.execute('get', { taskId: task.id })));
      expect(read.status).toBe('blocked');
      expect(textOf(await list.execute('list', {}))).toContain(`${task.id}: Stale [blocked]`);
    });
  });
});
