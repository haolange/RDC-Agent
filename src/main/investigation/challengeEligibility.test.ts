import { describe, expect, it } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  hypothesisClaim,
  sampleChallenge,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { openChallengesForCitedRecords } from './challengeEligibility';

describe('openChallengesForCitedRecords', () => {
  it('finds open Challenges against the records a result cites, and none elsewhere', async () => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-baseline'));
    const cited = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-cited'));
    const other = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-other'));
    await writeDraft(
      service,
      'challenge',
      sampleChallenge({ challengeId: 'cited-challenge', targetId: (cited.record as { claimId: string }).claimId }),
    );
    await writeDraft(
      service,
      'challenge',
      sampleChallenge({ challengeId: 'other-challenge', targetId: (other.record as { claimId: string }).claimId }),
    );

    expect(
      openChallengesForCitedRecords(await service.snapshot(SESSION_ID), [
        cited.contentUri,
        'session://outputs/receipt.json',
      ]),
    ).toEqual([{ challengeId: 'cited-challenge', followUp: expect.any(String) }]);
    expect(
      openChallengesForCitedRecords(await service.snapshot(SESSION_ID), ['session://outputs/receipt.json']),
    ).toEqual([]);
  });
});
