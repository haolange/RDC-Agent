import { describe, expect, it, vi } from 'vitest';

vi.mock('./DirectTaskTurnLifecycle', async (importOriginal) => ({
  declaredTaskSettlement: (await importOriginal<typeof import('./DirectTaskTurnLifecycle')>()).declaredTaskSettlement,
  listUnfinishedDirectTasks: vi.fn(async () => [{ taskId: 'task-a' }]),
  listActiveDelegations: vi.fn(async () => [{ id: 'exec-1' }]),
}));
vi.mock('../tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks')>()),
  getDelegatedTaskScope: () => null,
  TaskRegistry: class {
    requiredOutputGaps = async (outputs: Array<{ key: string }>) =>
      outputs.map(({ key }) => ({
        key,
        reason: `no completed Task returns ${JSON.stringify(key)} in its result.outputs.`,
      }));
  },
}));

import { MissionCompletionError } from '../../investigation/missionCompletionContract';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import {
  CompletionChecklistError,
  collectCompletionGaps,
  missionReadinessGaps,
  type CompletionGap,
} from './TurnCompletionChecklist';
import { TurnHandle, type TurnCompletionDeclaration } from './TurnCoordinator';

const restoreGap: CompletionGap = {
  id: 'capture_restore',
  code: 'RDC_RESTORE_UNCONFIRMED',
  reason: 'Capture Restoration Required. Checked: the signed entry position has no verified terminal receipt.',
  fix: 'Run rdc_probe capture_restore before declaring turn_complete.',
};
const completed: TurnCompletionDeclaration = { disposition: 'completed', evidenceRefs: [] };

describe('turn completion checklist', () => {
  it('logs the time of each check when a pass is slow', async () => {
    const log = vi.spyOn(runtimeLogService, 'log').mockImplementation(() => ({}) as never);
    const turn = new TurnHandle({ sessionKey: 'checklist', turnId: 'turn', generation: 1 });
    turn.completionReadinessGaps = async () => {
      vi.advanceTimersByTime(1_500);
      return [];
    };
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      await collectCompletionGaps({ sessionId: 'checklist', turnHandle: turn, declaration: completed, preview: true });
    } finally {
      vi.useRealTimers();
    }
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Closing checklist timing',
        summary: expect.stringMatching(/^Preview took 1500 ms: .*readiness 1500 ms/u),
      }),
    );
    log.mockRestore();
  });

  it('lets a verified stop decision leave direct Tasks unfinished while live work and restoration are still checked', async () => {
    const turn = new TurnHandle({ sessionKey: 'checklist', turnId: 'turn', generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    turn.completionReadinessGaps = async () => [restoreGap];
    const declaration: TurnCompletionDeclaration = {
      disposition: 'partial',
      evidenceRefs: [],
      result: {
        summary: 'Deliver the current observations.',
        outputs: {},
        counterevidence: [],
        scope: 'Current approved turn.',
        sideEffects: [],
        recoveryState: [],
        unresolved: [
          {
            gap: 'Independent verification',
            attempted: 'Omitted by user request',
            blocker: 'permission',
            resumeWhen: 'User asks to continue',
          },
        ],
      },
      userOverride: {
        userMessageId: 'stop',
        reason: 'User asked to stop.',
        verifiedUserMessage: 'Stop and deliver the draft.',
      },
    };
    const gaps = await collectCompletionGaps({ sessionId: 'checklist', turnHandle: turn, declaration });
    expect(gaps.map((gap) => gap.id)).toEqual(['delegation:exec-1', 'capture_restore']);
  });

  it('names an unsettled Task, an unfilled output, an unjoined delegation and an unrestored capture in one refusal', async () => {
    const turn = new TurnHandle({ sessionKey: 'checklist', turnId: 'turn', generation: 1 });
    turn.requiresApprovedGoalClosure = true;
    turn.requiredOutputs = [{ key: 'root_cause', kind: 'evidence' }];
    turn.completionReadinessGaps = async () => [restoreGap];
    const gaps = await collectCompletionGaps({ sessionId: 'checklist', turnHandle: turn, declaration: completed });
    expect(gaps.map((gap) => gap.id)).toEqual([
      'direct_task:task-a',
      'required_output:root_cause',
      'delegation:exec-1',
      'capture_restore',
    ]);
    const refusal = new CompletionChecklistError(gaps);
    expect(refusal.code).toBe('TASK_COMPLETION_DENIED');
    expect(refusal.message).toContain('4 item(s) unmet');
    expect(refusal.message).toContain('[required_output:root_cause] TASK_EXECUTION_REQUIREMENTS');
    expect(refusal.message).toContain('[direct_task:task-a] TASK_COMPLETION_DENIED');
    expect(refusal.message).toContain('[delegation:exec-1] TASK_COMPLETION_DENIED');
    expect(refusal.message).toContain('[capture_restore] RDC_RESTORE_UNCONFIRMED');
  });

  it('lists the report stages after a failing one as waiting on it, not as unmet', () => {
    const missing = new MissionCompletionError('missing_report', 'no ready report for this Mission.');
    const gaps = missionReadinessGaps(missing, 'completed');
    expect(gaps.map((gap) => [gap.id, gap.pendingOn])).toEqual([
      ['mission_report:report', undefined],
      ['mission_report:binding', 'mission_report:report'],
      ['mission_report:eligibility', 'mission_report:report'],
    ]);
    const message = new CompletionChecklistError(gaps).message;
    expect(message).toContain('1 item(s) unmet, 2 waiting on them');
    expect(message).toContain('[mission_report:binding] evaluated once [mission_report:report] is met.');
    expect(missionReadinessGaps(missing, 'partial').map((gap) => gap.id)).toEqual(['mission_report:report']);
  });
});
