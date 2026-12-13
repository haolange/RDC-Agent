import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskRegistry, createSessionTaskStore, registerDelegatedTaskScope, resolveSessionTasksDir } from '../tasks';
import { TurnHandle } from './TurnCoordinator';
import { createSubagentTools } from './SubagentTool';
import type { BackgroundSubagentStart } from './BackgroundSubagentService';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

const capsuleArgs = (extra: Record<string, unknown> = {}) => ({
  goal: 'Check the claim',
  task: 'Review it',
  scope: 'the claim only',
  acceptedFacts: [],
  hypotheses: [],
  challengeRefs: [],
  negativePaths: [],
  inputArtifactRefs: [],
  outputRequirements: 'a verdict',
  stopConditions: ['verdict reached'],
  requiredSkillIds: [] as string[],
  budget: {},
  ...extra,
});

function setup(options: { background?: boolean } = {}) {
  const sessionId = `subagent-tool-${randomUUID()}`;
  cleanup.push(() => rm(resolveSessionTasksDir(sessionId), { recursive: true, force: true }));
  const turn = new TurnHandle({ sessionKey: sessionId, turnId: `turn-${randomUUID()}`, generation: 1 });
  turn.runtimePlan = { accessCeiling: 'full', profileDelegates: ['verifier'] } as unknown as EffectiveRuntimePlan;
  const started: BackgroundSubagentStart[] = [];
  const host = {
    activeTurns: { getActiveTurn: () => turn },
    runSubagent: vi.fn(),
    ...(options.background === false
      ? {}
      : {
          startBackground: vi.fn(async (input: BackgroundSubagentStart) => {
            started.push(input);
            return { id: 'execution-1', generation: 1 } as never;
          }),
        }),
  };
  const tool = createSubagentTools(host, 'general', sessionId, turn)[0]!;
  return { sessionId, registry: new TaskRegistry(createSessionTaskStore(sessionId)), tool, started };
}

describe('subagent tool', () => {
  it('takes the profile and required methods from the Task when the Capsule omits them, and says so', async () => {
    const { registry, tool, started } = setup();
    const task = await registry.createTask('Review', {
      executionRequirements: {
        mode: 'subagent',
        profileId: 'verifier',
        requiredSkillIds: ['skeptic-review'],
        independentOfTaskIds: [],
      },
    });
    const outcome = await tool.execute('delegate', { ...capsuleArgs(), taskId: task.id, mode: 'background' });
    expect(started[0]).toMatchObject({ targetProfile: 'verifier' });
    expect(started[0]!.capsule).toMatchObject({ profile: 'verifier', requiredSkillIds: ['skeptic-review'] });
    const text = (outcome.content[0] as { text: string }).text;
    expect(text).toContain(`profile verifier was taken from Task ${task.id} executionRequirements`);
    expect(text).toContain('requiredSkillIds skeptic-review were added');
  });

  it('keeps a different explicit profile for the start to refuse', async () => {
    const { registry, tool, started } = setup();
    const task = await registry.createTask('Review', {
      executionRequirements: {
        mode: 'subagent',
        profileId: 'verifier',
        requiredSkillIds: [],
        independentOfTaskIds: [],
      },
    });
    await tool.execute('delegate', { ...capsuleArgs({ profile: 'general' }), taskId: task.id, mode: 'background' });
    expect(started[0]).toMatchObject({ targetProfile: 'general' });
    expect(started[0]!.capsule.profile).toBe('general');
  });

  it('names the missing condition of a background delegation', async () => {
    const { tool } = setup();
    await expect(tool.execute('no-task', { ...capsuleArgs(), mode: 'background' })).rejects.toThrow(
      'background mode requires taskId',
    );
    const unavailable = setup({ background: false });
    const task = await unavailable.registry.createTask('Work');
    await expect(
      unavailable.tool.execute('no-service', { ...capsuleArgs(), taskId: task.id, mode: 'background' }),
    ).rejects.toThrow('no background service is attached');
  });

  it("replaces a nested delegation's parentExecutionId with its own and refuses a Task outside its subtree by name", async () => {
    const { sessionId, registry, tool, started } = setup();
    const root = await registry.createTask('Owner');
    const own = await registry.startExecution(root.id, { mode: 'subagent', dispatch: 'wait' });
    const child = await registry.createTask('Child work', { parentTaskId: root.id });
    const outside = await registry.createTask('Outside');
    cleanup.push(
      registerDelegatedTaskScope(sessionId, {
        ownerSessionId: sessionId,
        rootTaskId: root.id,
        executionId: own.id,
        generation: own.generation,
      }),
    );
    const outcome = await tool.execute('nested', {
      ...capsuleArgs(),
      taskId: child.id,
      parentExecutionId: 'execution-guess',
      mode: 'background',
    });
    expect(started[0]).toMatchObject({ parentExecutionId: own.id });
    expect((outcome.content[0] as { text: string }).text).toContain(
      `parentExecutionId execution-guess was replaced by this execution's own ${own.id}`,
    );
    await expect(tool.execute('outside', { ...capsuleArgs(), taskId: outside.id, mode: 'background' })).rejects.toThrow(
      `descendant of the owning Task ${root.id}; ${outside.id} is not one. Its descendants: ${child.id}`,
    );
  });
});
