import { rmSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  baselineWorld,
  createInvestigationHarness,
  sampleCheckpoint,
  writeDraft,
} from '../testing/investigationTestFixtures';
import { enforceMissionTurnCompletion, enforceMissionTurnReadiness } from './missionCompletionContract';

it('requires current budget evidence and the exact Mission checkpoint for a General budget pause', async () => {
  const { service, sessionPath, sessionId } = createInvestigationHarness();
  try {
    await writeDraft(service, 'world_state', baselineWorld('budget-world'));
    const checkpoint = await writeDraft(service, 'checkpoint', {
      ...sampleCheckpoint({ currentWorldStateId: 'budget-world' }),
      unresolvedFrontier: 'Measure the remaining pass.',
    });
    const base = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId,
      finalAnswerText: 'Paused with remaining work.',
      disposition: 'budget_paused' as const,
      service,
    };
    const ref = { uri: checkpoint.contentUri, hash: checkpoint.contentHash };
    await expect(async () => await enforceMissionTurnCompletion({ ...base, evidenceRefs: [ref] })).rejects.toThrow(
      'current root limit',
    );
    await expect(async () => await enforceMissionTurnReadiness({ ...base, evidenceRefs: [ref] })).rejects.toThrow(
      'current root limit',
    );
    await expect(
      async () =>
        await enforceMissionTurnCompletion({
          ...base,
          evidenceRefs: [{ ...ref, hash: '0'.repeat(64) }],
          budgetEvidence: { kind: 'provider-turns', remaining: 2, limit: 10 },
        }),
    ).rejects.toThrow('checkpoint');
    await expect(
      (async () =>
        await enforceMissionTurnCompletion({
          ...base,
          evidenceRefs: [ref],
          budgetEvidence: { kind: 'provider-turns', remaining: 2, limit: 10 },
        }))(),
    ).resolves.not.toThrow();
    await expect(
      (async () =>
        await enforceMissionTurnReadiness({
          ...base,
          evidenceRefs: [ref],
          budgetEvidence: { kind: 'tool-calls', consumed: 3, limit: 3 },
        }))(),
    ).resolves.not.toThrow();
  } finally {
    rmSync(sessionPath, { recursive: true, force: true });
  }
});
