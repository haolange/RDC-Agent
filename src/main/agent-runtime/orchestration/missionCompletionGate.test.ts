import { describe, expect, it } from 'vitest';
import {
  assertMissionTurnCompletion,
  enforceMissionTurnCompletion,
  MissionCompletionError,
} from '../../investigation/missionCompletionContract';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  sampleCheckpoint,
  writeDraft,
} from '../../testing/investigationTestFixtures';

describe('Mission turn completion gate', () => {
  it('does not affect General', async () => {
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'general',
        sessionId: SESSION_ID,
        finalAnswerText: 'ordinary work is done',
      }),
    ).toBeUndefined();
  });

  it.each(['debugger', 'analyzer', 'optimizer'] as const)(
    '%s cannot complete without a report or checkpoint',
    async (mission) => {
      const missingReport = createInvestigationHarness();
      await writeDraft(missingReport.service, 'world_state', baselineWorld(), { mission });
      await writeDraft(
        missingReport.service,
        'checkpoint',
        sampleCheckpoint({
          checkpointId: `cp-${mission}-gate`,
          currentWorldStateId: 'ws-baseline',
        }),
        { mission },
      );
      await expect(
        async () =>
          await assertMissionTurnCompletion({
            profileId: mission,
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            finalAnswerText: 'hook text and output_register are not enough',
            service: missingReport.service,
          }),
      ).rejects.toThrow(MissionCompletionError);

      const missingCheckpoint = createInvestigationHarness();
      await writeDraft(missingCheckpoint.service, 'world_state', baselineWorld(), { mission });
      await expect(
        async () =>
          await assertMissionTurnCompletion({
            profileId: mission,
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            finalAnswerText: 'final without checkpoint',
            service: missingCheckpoint.service,
          }),
      ).rejects.toThrow(/missing_checkpoint|missing_report|MISSION_COMPLETION_DENIED/);
    },
  );
});
