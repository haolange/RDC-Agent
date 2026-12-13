import { describe, expect, it, vi } from 'vitest';

const { openSignedExperiments } = vi.hoisted(() => ({ openSignedExperiments: vi.fn() }));
vi.mock('../../investigation/signedExperimentClosure', () => ({ openSignedExperiments }));
vi.mock('../tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks')>()),
  getDelegatedTaskScope: (sessionId: string) =>
    sessionId === 'child' ? { ownerSessionId: 'owner', rootTaskId: 'task-root', executionId: 'exec' } : null,
}));

import { collectCompletionGaps } from './TurnCompletionChecklist';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

const partial: TurnCompletionDeclaration = {
  disposition: 'partial',
  evidenceRefs: [],
  result: {
    summary: 'Ran the change and rolled it back.',
    outputs: {},
    counterevidence: [],
    scope: 'E1',
    sideEffects: [],
    recoveryState: [],
    unresolved: [{ gap: 'final frame', attempted: 'none', blocker: 'capability', resumeWhen: 'never' }],
  },
};

describe('a delegated child closes the experiments it signed', () => {
  it('names an open signed experiment in any disposition, and nothing once none is open', async () => {
    openSignedExperiments.mockReturnValueOnce([{ experimentId: 'exp-light', status: 'designed' }]);
    const gaps = await collectCompletionGaps({ sessionId: 'child', turnHandle: undefined, declaration: partial });
    expect(openSignedExperiments).toHaveBeenCalledWith('child', 'owner');
    expect(gaps).toEqual([
      expect.objectContaining({
        id: 'experiment:exp-light',
        code: 'TURN_COMPLETION_INVALID',
        reason: expect.stringContaining('still designed'),
        fix: expect.stringContaining('rolled_back'),
      }),
    ]);

    openSignedExperiments.mockReturnValueOnce([]);
    expect(await collectCompletionGaps({ sessionId: 'child', turnHandle: undefined, declaration: partial })).toEqual(
      [],
    );
    openSignedExperiments.mockClear();
    await collectCompletionGaps({ sessionId: 'root', turnHandle: undefined, declaration: partial });
    expect(openSignedExperiments).not.toHaveBeenCalled();
  });
});
