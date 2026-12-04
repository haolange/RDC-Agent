import { describe, expect, it, vi } from 'vitest';

vi.mock('./DirectTaskTurnLifecycle', () => ({
  listUnfinishedDirectTasks: vi.fn(async () => []),
  listActiveDelegations: vi.fn(async () => []),
}));

import { createApprovedGoalClosingCheck } from './AgentTurnCompletionGuards';
import { TurnHandle } from './TurnCoordinator';
import type { AgentTurnRun } from './AgentTurnRunner';
import type { ClosingReviewGate } from './ClosingReviewGate';
import type { TaskRegistry } from '../tasks';

const settledRegistry = {
  assertApprovedTasksCompleted: async () => undefined,
  getTask: async () => null,
} as unknown as TaskRegistry;

function setup(gate: Partial<ClosingReviewGate>, registry = settledRegistry) {
  const turn = new TurnHandle({ sessionKey: 'closing-guard', turnId: 'turn', generation: 1 });
  const fullGate: ClosingReviewGate = {
    reviews: (disposition) => ['completed', 'partial', 'blocked'].includes(disposition),
    decide: vi.fn(),
    noteUnreviewedDeclaration: vi.fn(),
    noteConditionsChanged: vi.fn(),
    pendingObligation: () => undefined,
    acceptedIsCurrent: async () => true,
    terminalFailure: null,
    pausedForUser: false,
    ...gate,
  };
  const run = { turnHandle: turn, executionScopeId: 'closing-guard' } as unknown as AgentTurnRun;
  return { turn, check: createApprovedGoalClosingCheck(run, fullGate, registry) };
}

describe('approved goal closing check', () => {
  it('restates the pending closing-review action when the model writes a reply without declaring again', async () => {
    const { turn, check } = setup({
      pendingObligation: () => '# Closing Review Pending\nNext action: delegate the original.',
    });
    expect(turn.completionDeclaration).toBeNull();
    expect(await check()).toContain('# Closing Review Pending');
  });

  it('withdraws an accepted declaration once later work changed what it describes', async () => {
    let current = true;
    const { turn, check } = setup({ acceptedIsCurrent: async () => current });
    turn.completionDeclaration = { disposition: 'partial', evidenceRefs: [] };
    expect(await check()).toBeUndefined();
    current = false;
    expect(await check()).toContain('# Closing Review Required');
    expect(turn.completionDeclaration).toBeNull();
  });

  it('lets the turn end with a reply once the review has declined the limit of declarations', async () => {
    const openTask = {
      assertApprovedTasksCompleted: async () => {
        throw new Error('TASK_EXECUTION_REQUIREMENTS: approved Task is not completed: task-1');
      },
      getTask: async () => null,
    } as unknown as TaskRegistry;
    const pending = () => '# Closing Review Pending';
    expect(await setup({ pendingObligation: pending }, openTask).check()).toContain('# Closing Review Pending');
    const { check } = setup({ pausedForUser: true, pendingObligation: pending }, openTask);
    expect(await check()).toBeUndefined();
    expect(await check(async () => undefined)).toBeUndefined();
  });

  it('leaves a budget pause the review does not judge to the existing obligations', async () => {
    const acceptedIsCurrent = vi.fn(async () => false);
    const { turn, check } = setup({ acceptedIsCurrent });
    turn.completionDeclaration = { disposition: 'budget_paused', evidenceRefs: [] };
    expect(await check()).toBeUndefined();
    expect(acceptedIsCurrent).not.toHaveBeenCalled();
  });
});
