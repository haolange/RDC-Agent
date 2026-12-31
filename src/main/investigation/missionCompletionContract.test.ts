import { describe, expect, it, vi } from 'vitest';
import {
  SESSION_ID,
  baselineWorld,
  createInvestigationHarness,
  derivedStructureClaim,
  evidenceOf,
  exclusiveWorld,
  hypothesisClaim,
  observedClaim,
  recordedExperiment,
  sampleCheckpoint,
  sampleChallenge,
  sampleReport,
  sampleReportContract,
  seedNote,
  writeDraft,
  writeReadyReport,
} from '../testing/investigationTestFixtures';
import { GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { executionReceiptFixtures } from '../testing/investigationExecutionFixtures';
import { InvestigationError } from './investigationErrors';
import { debuggerCompletionGap } from './debuggerCompletion';
import {
  assertMissionTurnCompletion,
  enforceMissionTurnReadiness,
  enforceMissionTurnCompletion,
  isAllowedMissionCompletionStatus,
  MissionCompletionError,
  reportStatusForbidsCompleted,
} from './missionCompletionContract';
import type { InvestigationArtifactService } from './InvestigationArtifactService';
import type { ClaimRecord, ExperimentRecord } from '@shared/types/renderdocInvestigation';

const MISSIONS = ['debugger', 'analyzer', 'optimizer'] as const;

async function seedCheckpoint(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  mission: (typeof MISSIONS)[number],
) {
  await writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission });
  return await writeDraft(
    service,
    'checkpoint',
    sampleCheckpoint({
      checkpointId: `cp-${mission}`,
      currentWorldStateId: 'ws-baseline',
    }),
    { mission },
  );
}

async function seedHypothesis(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  mission: (typeof MISSIONS)[number],
) {
  return await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', `claim-${mission}`), { mission });
}

const reportRef = (report: { contentUri: string; contentHash: string }) => ({
  uri: report.contentUri,
  hash: report.contentHash,
});

describe('missionCompletionContract', () => {
  it('requires the exact delivered draft to record checks waived by the authorizing user message', async () => {
    const { service } = createInvestigationHarness();
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'analyzer' as const,
      sessionId: SESSION_ID,
      disposition: 'partial' as const,
      finalAnswerText: 'Delivered the observations so far.',
      userOverride: { userMessageId: 'human-stop', waivedChecks: ['independent_verifier'] },
      service,
    };
    const waiver = {
      check: 'independent_verifier',
      reason: 'User requested partial delivery.',
      userMessageId: 'human-stop',
    };
    const otherMission = await writeDraft(
      service,
      'report',
      { ...sampleReport({ mission: 'debugger', claimIds: [] }), waivedChecks: [waiver] },
      {
        mission: 'debugger',
      },
    );
    const wrongUser = await writeDraft(
      service,
      'report',
      {
        ...sampleReport({ mission: 'analyzer', claimIds: [] }),
        waivedChecks: [{ ...waiver, userMessageId: 'another-user-message' }],
      },
      { mission: 'analyzer' },
    );
    await expect(
      async () =>
        await enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(otherMission), reportRef(wrongUser)] }),
    ).rejects.toThrow(/authorizing user message/);
    const overrideWithoutChecks = { userMessageId: 'human-stop' };
    await expect(
      async () =>
        await enforceMissionTurnReadiness({
          ...input,
          userOverride: overrideWithoutChecks,
          evidenceRefs: [reportRef(wrongUser)],
        }),
    ).rejects.toThrow(/authorizing user message/);

    const report = await writeDraft(
      service,
      'report',
      { ...sampleReport({ mission: 'analyzer', claimIds: [] }), waivedChecks: [waiver] },
      {
        mission: 'analyzer',
      },
    );
    const binding = reportRef(report);
    await expect(
      async () => await enforceMissionTurnReadiness({ ...input, evidenceRefs: [{ ...binding, hash: 'a'.repeat(64) }] }),
    ).rejects.toThrow(/draft report|contentHash/);
    expect(await enforceMissionTurnCompletion({ ...input, evidenceRefs: [binding] })).toEqual(binding);
    expect(
      await enforceMissionTurnCompletion({ ...input, userOverride: overrideWithoutChecks, evidenceRefs: [binding] }),
    ).toEqual(binding);
  });

  it('requires a draft after an actual measurement even before the model wraps it in an investigation record', async () => {
    const { resolver, service } = createInvestigationHarness();
    const receipts = new GpuExecutionReceipts(resolver, () => 'test-receipt-key');
    const measurement = executionReceiptFixtures(SESSION_ID, 'timing')[0]!;
    const ref = receipts.write(measurement);
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'optimizer' as const,
      sessionId: SESSION_ID,
      investigationStartedAt: measurement.startedAt,
      disposition: 'partial' as const,
      service,
    };
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(/draft report/);
    const next = { ...input, investigationStartedAt: measurement.completedAt + 1 };
    await expect((async () => await enforceMissionTurnReadiness(next))()).resolves.not.toThrow();
    await expect(
      async () =>
        await enforceMissionTurnReadiness({ ...next, evidenceRefs: [{ uri: ref.uri, hash: ref.expectedHash }] }),
    ).rejects.toThrow(/draft report/);
  });
  it('delivers a current draft for partial findings and permits an early stop without findings', async () => {
    const { resolver, service } = createInvestigationHarness();
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'analyzer' as const,
      investigationStartedAt: Date.parse('2026-09-01T00:00:00Z'),
      sessionId: SESSION_ID,
      disposition: 'partial' as const,
      finalAnswerText: 'The producer pass is known. The inputs could not all be observed.',
      service,
    };
    await writeDraft(service, 'world_state', baselineWorld('baseline'), { mission: 'analyzer' });
    expect(await enforceMissionTurnCompletion(input)).toBeUndefined();
    const evidence = await writeDraft(service, 'evidence', evidenceOf('baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const earlyNextCycle = { ...input, investigationStartedAt: input.investigationStartedAt + 1 };
    expect(await enforceMissionTurnCompletion(earlyNextCycle)).toBeUndefined();
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(/investigation_write/);
    await expect(
      async () =>
        await writeDraft(service, 'report', sampleReport({ mission: 'analyzer', claimIds: [] }), {
          mission: 'analyzer',
          artifactId: 'not/an-opaque-id',
        }),
    ).rejects.toThrow(/opaque investigation id/);
    await expect(
      async () => await enforceMissionTurnCompletion({ ...input, evidenceRefs: [reportRef(evidence)] }),
    ).rejects.toThrow(/draft report/);
    const report = await writeDraft(service, 'report', sampleReport({ mission: 'analyzer', claimIds: [] }), {
      mission: 'analyzer',
    });
    const refs = { ...input, evidenceRefs: [reportRef(report)] };
    await expect((async () => await enforceMissionTurnReadiness(refs))()).resolves.not.toThrow();
    expect(await enforceMissionTurnCompletion(refs)).toEqual(reportRef(report));
    await expect(
      async () => await enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(evidence)] }),
    ).rejects.toThrow(/evidenceRefs/);
    await expect(
      async () =>
        await enforceMissionTurnReadiness({
          ...earlyNextCycle,
          evidenceRefs: [reportRef(evidence), reportRef(report)],
        }),
    ).rejects.toThrow(/draft report/);
    const reviewed = await writeDraft(
      service,
      'report',
      sampleReport({
        mission: 'analyzer',
        claimIds: [],
        reportContract: sampleReportContract([evidence.manifest.artifactId], {
          status: 'partial',
          verification: 'The producer was independently checked. The consumer remains unknown.',
        }),
      }),
      { mission: 'analyzer', supersedes: report.manifest.artifactId },
    );
    await expect(async () => await enforceMissionTurnCompletion(refs)).rejects.toThrow(/evidenceRefs/);
    const reviewedInput = { ...input, evidenceRefs: [reportRef(reviewed)] };
    await expect((async () => await enforceMissionTurnReadiness(reviewedInput))()).resolves.not.toThrow();
    expect(await enforceMissionTurnCompletion(reviewedInput)).toEqual(reportRef(reviewed));
    expect(await enforceMissionTurnCompletion({ ...input, disposition: 'blocked' })).toBeUndefined();
  });

  it('binds the exact declared report without requiring internal identifiers in the answer', async () => {
    const { resolver, service } = createInvestigationHarness();
    await seedCheckpoint(service, 'analyzer');
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const source = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-declared-report'), {
      mission: 'analyzer',
    });
    const report = await writeReadyReport(service, {
      mission: 'analyzer',
      source,
      claimIds: ['claim-declared-report'],
    });
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'analyzer' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash }],
      independentReviews: [[reportRef(source), reportRef(ev)]],
      finalAnswerText: 'The analysis is complete. [Read the report](report.md).',
      service,
    };
    await expect((async () => await enforceMissionTurnReadiness(input))()).resolves.not.toThrow();
    expect((await assertMissionTurnCompletion(input)).reportArtifactId).toBe(report.manifest.artifactId);
    expect(
      (
        await assertMissionTurnCompletion({
          ...input,
          evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash.slice(7) }],
        })
      ).reportArtifactId,
    ).toBe(report.manifest.artifactId);
    const rework = await writeDraft(service, 'report', report.record, {
      mission: 'analyzer',
      supersedes: report.manifest.artifactId,
    });
    await expect(async () => await assertMissionTurnCompletion(input)).rejects.toThrow(/ready kind=report/);
    const reviewed = await writeDraft(
      service,
      'report',
      {
        ...report.record,
        reportContract: sampleReportContract([source.manifest.artifactId], {
          verification: 'The independent review covered the producer and consumer records.',
        }),
      },
      {
        mission: 'analyzer',
        status: 'ready',
        sourceRefs: report.manifest.sourceRefs,
        supersedes: rework.manifest.artifactId,
      },
    );
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(/evidenceRefs/);
    const reviewedInput = { ...input, evidenceRefs: [reportRef(reviewed)] };
    await expect((async () => await enforceMissionTurnReadiness(reviewedInput))()).resolves.not.toThrow();
    expect(await enforceMissionTurnCompletion(reviewedInput)).toEqual(reportRef(reviewed));
  });

  it('rejects missing completion artifacts and references at declaration time', async () => {
    const { service } = createInvestigationHarness();
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      service,
    };
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(
      /dereferenceable MissionCheckpoint/,
    );
    await seedCheckpoint(service, 'debugger');
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(/ready kind=report/);
    const claim = await seedHypothesis(service, 'debugger');
    const report = await writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: [(claim.record as ClaimRecord).claimId],
    });
    // Citing nothing binds the only ready report, which then fails its own content check.
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(/causal conclusion/);
    await expect(
      async () => await enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(report)] }),
    ).rejects.toThrow(/Localization alone/);
    await expect(
      async () =>
        await assertMissionTurnCompletion({ ...input, evidenceRefs: [reportRef(report)], finalAnswerText: '  ' }),
    ).rejects.toThrow(/canonical final answer/);
    await expect(
      (async () => await enforceMissionTurnReadiness({ ...input, disposition: 'partial', sessionId: null }))(),
    ).resolves.not.toThrow();
  });

  it('reports a record that breaks an invariant on read as a completion denial, not a turn failure', async () => {
    const { service } = createInvestigationHarness();
    const snapshot = Object.assign(Object.create(await service.snapshot(SESSION_ID)), {
      list: () => {
        throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', 'S-CLAIM-01: projection no longer matches.');
      },
    });
    const broken = { snapshot: async () => snapshot } as unknown as InvestigationArtifactService;
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      service: broken,
    };
    await expect(async () => await enforceMissionTurnReadiness(input)).rejects.toThrow(
      expect.objectContaining({ code: 'MISSION_COMPLETION_DENIED', reason: 'record_invalid' }),
    );
  });

  it('does not constrain General', async () => {
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'general',
        sessionId: SESSION_ID,
        finalAnswerText: 'done without artifacts',
      }),
    ).toBeUndefined();
    await expect(
      (async () =>
        await enforceMissionTurnCompletion({
          profileId: 'general',
          sessionId: null,
          finalAnswerText: '',
        }))(),
    ).resolves.not.toThrow();
  });

  it.each(MISSIONS)('%s can clarify an intent without claiming investigation completion', async (profileId) => {
    await expect(
      (async () =>
        await enforceMissionTurnCompletion({
          profileId,
          completionContract: 'investigation-report',
          investigationMission: profileId,
          sessionId: SESSION_ID,
          finalAnswerText: 'What should this area look like?',
        }))(),
    ).resolves.not.toThrow();
    await expect(
      async () =>
        await enforceMissionTurnCompletion({
          profileId,
          completionContract: 'investigation-report',
          investigationMission: profileId,
          sessionId: SESSION_ID,
          finalAnswerText: 'Done.',
          disposition: 'completed',
          service: createInvestigationHarness().service,
        }),
    ).rejects.toThrow(MissionCompletionError);
  });

  it('does not infer a mission from the profile id', async () => {
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'debugger',
        sessionId: SESSION_ID,
        finalAnswerText: 'Done.',
        disposition: 'completed',
      }),
    ).toBeUndefined();
  });

  it.each(['partial', 'blocked'] as const)('allows honest %s without promoting a report', async (disposition) => {
    await expect(
      (async () =>
        await enforceMissionTurnCompletion({
          profileId: 'debugger',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: SESSION_ID,
          finalAnswerText: 'Unresolved.',
          disposition,
        }))(),
    ).resolves.not.toThrow();
  });

  it.each(MISSIONS)('%s cannot complete without a report', async (mission) => {
    const { service } = createInvestigationHarness();
    await seedCheckpoint(service, mission);
    await expect(
      async () =>
        await assertMissionTurnCompletion({
          profileId: mission,
          completionContract: 'investigation-report',
          investigationMission: mission,
          sessionId: SESSION_ID,
          finalAnswerText: 'Mission finished in prose only.',
          service,
        }),
    ).rejects.toThrow(MissionCompletionError);
    try {
      await assertMissionTurnCompletion({
        profileId: mission,
        completionContract: 'investigation-report',
        investigationMission: mission,
        sessionId: SESSION_ID,
        finalAnswerText: 'Mission finished in prose only.',
        service,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(MissionCompletionError);
      expect((error as MissionCompletionError).code).toBe('MISSION_COMPLETION_DENIED');
      expect((error as MissionCompletionError).reason).toBe('missing_report');
    }
  });

  it.each(MISSIONS)('%s cannot complete without a checkpoint', async (mission) => {
    const { service } = createInvestigationHarness();
    await writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission });
    const claim = await seedHypothesis(service, mission);
    const report = await writeReadyReport(service, {
      mission,
      source: claim,
      claimIds: [`claim-${mission}`],
    });
    const finalAnswer = `See ${report.manifest.artifactId} ${report.contentHash}`;
    await expect(
      async () =>
        await assertMissionTurnCompletion({
          profileId: mission,
          completionContract: 'investigation-report',
          investigationMission: mission,
          sessionId: SESSION_ID,
          finalAnswerText: finalAnswer,
          service,
        }),
    ).rejects.toThrow(/missing_checkpoint|MISSION_COMPLETION_DENIED/);
    try {
      await assertMissionTurnCompletion({
        profileId: mission,
        completionContract: 'investigation-report',
        investigationMission: mission,
        sessionId: SESSION_ID,
        finalAnswerText: finalAnswer,
        service,
      });
    } catch (error) {
      expect((error as MissionCompletionError).reason).toBe('missing_checkpoint');
    }
  });

  it.each(MISSIONS)(
    '%s requires the exact declared report and its current version',
    { timeout: 15_000 },
    async (mission) => {
      const { resolver, service } = createInvestigationHarness();
      await seedCheckpoint(service, mission);
      const extras = await seedMissionMethod(service, resolver, mission);
      const claim = extras.claim;
      const report = await writeReadyReport(service, {
        mission,
        source: claim,
        claimIds: extras.claimIds,
        evidenceIds: extras.evidenceIds,
        experimentIds: extras.experimentIds,
      });
      const base = {
        profileId: mission,
        completionContract: 'investigation-report' as const,
        investigationMission: mission,
        sessionId: SESSION_ID,
        disposition: 'completed' as const,
        finalAnswerText: `See ${report.manifest.artifactId} ${report.contentHash}`,
        service,
        independentReviews: extras.independentReviews,
      };
      // Citing nothing binds the only ready report; a citation of another record or version is refused.
      await expect(
        (async () => await enforceMissionTurnReadiness({ ...base, evidenceRefs: [] }))(),
      ).resolves.not.toThrow();
      for (const evidenceRefs of [
        [{ ...reportRef(report), uri: 'session://investigation/records/other.json' }],
        [{ ...reportRef(report), hash: `sha256:${'0'.repeat(64)}` }],
      ]) {
        await expect(async () => await enforceMissionTurnReadiness({ ...base, evidenceRefs })).rejects.toThrow(
          /evidenceRefs/,
        );
        await expect(async () => await assertMissionTurnCompletion({ ...base, evidenceRefs })).rejects.toThrow(
          /evidenceRefs/,
        );
      }
      const receipt = await assertMissionTurnCompletion({ ...base, evidenceRefs: [reportRef(report)] });
      expect(receipt.reportArtifactId).toBe(report.manifest.artifactId);
      expect(receipt.reportContentHash).toBe(report.contentHash);
      expect(receipt.checkpointId).toBe(`cp-${mission}`);
    },
  );

  it('allows only the closed success status set', { timeout: 15_000 }, async () => {
    for (const allowed of ['verified', 'VERIFIED', 'conclusive', 'Complete', 'complete']) {
      expect(isAllowedMissionCompletionStatus(allowed)).toBe(true);
      expect(reportStatusForbidsCompleted(allowed)).toBe(false);
    }
    for (const denied of [
      'Partial',
      'Inconclusive',
      'Blocked',
      'Pending',
      'Failed',
      'Unknown',
      'Partially',
      'done',
      'almost complete',
      '',
    ]) {
      expect(isAllowedMissionCompletionStatus(denied)).toBe(false);
      expect(reportStatusForbidsCompleted(denied)).toBe(true);
    }
    const { service } = createInvestigationHarness();
    await seedCheckpoint(service, 'debugger');
    const claim = await seedHypothesis(service, 'debugger');
    const report = await writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: ['claim-debugger'],
      reportContract: sampleReportContract([claim.manifest.artifactId], { status: 'Pending' }),
    });
    await expect(
      async () =>
        await enforceMissionTurnReadiness({
          profileId: 'debugger',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: SESSION_ID,
          disposition: 'completed',
          evidenceRefs: [reportRef(report)],
          service,
        }),
    ).rejects.toThrow(/report.status/);
    await expect(
      async () =>
        await assertMissionTurnCompletion({
          profileId: 'debugger',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: SESSION_ID,
          finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
          evidenceRefs: [reportRef(report)],
          service,
        }),
    ).rejects.toThrow(/non_complete_status|MISSION_COMPLETION_DENIED/);
  });

  it('denies completion while a deliverable the approved plan lists is missing', async () => {
    const { resolver, service } = createInvestigationHarness();
    await seedCheckpoint(service, 'analyzer');
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const observed = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer-obs'), {
      mission: 'analyzer',
    });
    const report = await writeReadyReport(service, {
      mission: 'analyzer',
      source: observed,
      claimIds: ['claim-analyzer-obs'],
    });
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'analyzer' as const,
      deliverables: ['visual_report' as const],
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      evidenceRefs: [reportRef(report)],
      independentReviews: [[reportRef(observed), reportRef(ev)]],
      service,
    };
    for (const check of [
      async () => await enforceMissionTurnReadiness(input),
      async () => await assertMissionTurnCompletion({ ...input, finalAnswerText: 'Done.' }),
    ]) {
      const error: unknown = await check().then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(MissionCompletionError);
      expect(error).toMatchObject({
        reason: 'missing_deliverable',
        message: expect.stringMatching(new RegExp(`visual_report.*${report.manifest.artifactId}`)),
      });
    }
  });

  it('allows an appropriately scoped Analyzer report without inventing other explanation layers', async () => {
    const { resolver, service } = createInvestigationHarness();
    await seedCheckpoint(service, 'analyzer');
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const observed = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer-obs'), {
      mission: 'analyzer',
    });
    const report = await writeReadyReport(service, {
      mission: 'analyzer',
      source: observed,
      claimIds: ['claim-analyzer-obs'],
    });
    await expect(
      (async () =>
        await assertMissionTurnCompletion({
          profileId: 'analyzer',
          completionContract: 'investigation-report',
          investigationMission: 'analyzer',
          sessionId: SESSION_ID,
          finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
          evidenceRefs: [reportRef(report)],
          independentReviews: [[reportRef(observed), reportRef(ev)]],
          service,
        }))(),
    ).resolves.not.toThrow();
  });

  it(
    'blocks completion for an open Challenge against the reported source, not an unrelated finding',
    { timeout: 45_000 },
    async () => {
      const { service, resolver } = createInvestigationHarness();
      await seedCheckpoint(service, 'debugger');
      const {
        claim: source,
        experimentIds,
        independentReviews,
      } = await seedMissionMethod(service, resolver, 'debugger');
      const unrelated = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-unrelated'));
      const unrelatedChallenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'unrelated-challenge',
          targetId: (unrelated.record as { claimId: string }).claimId,
        }),
      );
      const report = await writeReadyReport(service, {
        mission: 'debugger',
        source,
        claimIds: [(source.record as ClaimRecord).claimId],
        experimentIds,
      });
      const input = {
        profileId: 'debugger',
        completionContract: 'investigation-report' as const,
        investigationMission: 'debugger' as const,
        sessionId: SESSION_ID,
        finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
        evidenceRefs: [reportRef(report)],
        independentReviews,
        service,
      };
      const readiness = { ...input, disposition: 'completed' as const };
      await expect((async () => await enforceMissionTurnReadiness(readiness))()).resolves.not.toThrow();
      await expect((async () => await assertMissionTurnCompletion(input))()).resolves.not.toThrow();
      const challenge = await writeDraft(
        service,
        'challenge',
        sampleChallenge({ challengeId: 'source-challenge', targetId: (source.record as { claimId: string }).claimId }),
      );
      await expect(async () => await enforceMissionTurnReadiness(readiness)).rejects.toThrow('source-challenge');
      await expect(async () => await assertMissionTurnCompletion(input)).rejects.toThrow('source-challenge');
      await writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'source-challenge',
          targetId: (source.record as { claimId: string }).claimId,
          status: 'resolved',
          resolutionClaimId: (source.record as { claimId: string }).claimId,
        }),
        { supersedes: challenge.manifest.artifactId },
      );
      expect((await service.snapshot(SESSION_ID)).record(unrelatedChallenge.manifest.artifactId).record).toMatchObject({
        status: 'open',
      });
      await expect((async () => await enforceMissionTurnReadiness(readiness))()).resolves.not.toThrow();
      await expect((async () => await assertMissionTurnCompletion(input))()).resolves.not.toThrow();
    },
  );

  it('allows a declaration when another ready report satisfies the contract', { timeout: 15_000 }, async () => {
    const { service, resolver } = createInvestigationHarness();
    await seedCheckpoint(service, 'debugger');
    const { claim, experimentIds, independentReviews } = await seedMissionMethod(service, resolver, 'debugger');
    const claimIds = [(claim.record as ClaimRecord).claimId];
    const pending = await writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds,
      reportContract: sampleReportContract([claim.manifest.artifactId], { status: 'Pending' }),
    });
    const complete = await writeReadyReport(service, { mission: 'debugger', source: claim, claimIds, experimentIds });
    const input = {
      profileId: 'debugger',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      independentReviews,
      service,
    };
    await expect(
      (async () =>
        await enforceMissionTurnReadiness({
          ...input,
          disposition: 'completed',
          evidenceRefs: [reportRef(complete)],
        }))(),
    ).resolves.not.toThrow();
    await expect(
      async () =>
        await assertMissionTurnCompletion({
          ...input,
          evidenceRefs: [reportRef(pending)],
          finalAnswerText: 'Pending report.',
        }),
    ).rejects.toThrow(/report.status/);
    await expect(
      (async () =>
        await assertMissionTurnCompletion({
          ...input,
          evidenceRefs: [reportRef(complete)],
          finalAnswerText: 'Complete report.',
        }))(),
    ).resolves.not.toThrow();
  });

  it.each([
    new Error('unexpected report lookup failure'),
    new InvestigationError('INVESTIGATION_STORAGE_FAILED', 'report storage unavailable'),
  ])('propagates unexpected report validation failures instead of trying another report: %s', async (failure) => {
    const source = hypothesisClaim('ws-baseline', 'claim-lookup');
    const record = sampleReport({
      mission: 'debugger',
      claimIds: [source.claimId],
      reportContract: sampleReportContract(['source-artifact']),
    });
    const lookup = {
      getArtifact: (artifactId: string) => ({ artifactId }),
      getClaim: () => source,
      getWorldState: () => null,
      getEvidence: () => null,
      getExperiment: () => null,
    };
    const snapshot = {
      list: (filter: { kind: string }) =>
        filter.kind === 'checkpoint'
          ? [{ artifactId: 'checkpoint', status: 'draft' }]
          : filter.kind === 'report'
            ? [
                { artifactId: 'report-a', status: 'ready' },
                { artifactId: 'report-b', status: 'ready' },
              ]
            : [],
      record: (artifactId: string) =>
        artifactId === 'checkpoint'
          ? { manifest: { artifactId, status: 'draft', mission: 'debugger' }, record: { checkpointId: 'checkpoint' } }
          : {
              manifest: { artifactId, status: 'ready', kind: 'report', mission: 'debugger' },
              contentUri: `session://investigation/records/${artifactId}.json`,
              contentHash: 'sha256:test',
              record,
            },
      lookup: vi
        .fn()
        .mockImplementationOnce(() => {
          throw failure;
        })
        .mockReturnValue(lookup),
    };
    const service = { snapshot: async () => snapshot } as unknown as InvestigationArtifactService;
    await expect(
      async () =>
        await enforceMissionTurnReadiness({
          profileId: 'general',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: SESSION_ID,
          disposition: 'completed',
          evidenceRefs: [{ uri: 'session://investigation/records/report-b.json', hash: 'sha256:test' }],
          service,
        }),
    ).rejects.toThrow(failure.message);
  });

  it('accepts a reviewed effect when an experiment misses its prediction and requires review of the same evidence', async () => {
    const { service, resolver } = createInvestigationHarness();
    await seedCheckpoint(service, 'debugger');
    const { claimIds, experimentIds, independentReviews } = await seedMissionMethod(service, resolver, 'debugger', {
      summary: 'The replacement changed the target and the control. The predicted target-only fix failed.',
      accepted: false,
    });
    const report = sampleReport({ mission: 'debugger', claimIds, experimentIds });
    const [source, experiment, baseline, variant] = independentReviews[0];
    expect(debuggerCompletionGap(report, await service.snapshot(SESSION_ID), independentReviews)).toBeUndefined();
    // Split reads across multiple independent verifier runs merge when hashes match.
    expect(
      debuggerCompletionGap(report, await service.snapshot(SESSION_ID), [
        [source, experiment],
        [baseline, variant],
      ]),
    ).toBeUndefined();
    // Incomplete reads name the exact missing references.
    expect(debuggerCompletionGap(report, await service.snapshot(SESSION_ID), [[source, experiment]])).toMatch(
      /not been read by any completed independent review:.*baseline.*variant.*inputArtifactRefs/i,
    );
    expect(
      debuggerCompletionGap(report, await service.snapshot(SESSION_ID), [
        [{ ...source, hash: '0'.repeat(64) }, experiment, baseline, variant],
      ]),
    ).toMatch(/not been read by any completed independent review/);
    expect(
      debuggerCompletionGap({ ...report, experimentIds: [] }, await service.snapshot(SESSION_ID), independentReviews),
    ).toMatch(/experimentId/);
  });

  it('allows observed_evidence debugger completion with verified independent reads while keeping S-CAUSAL-01 strict', async () => {
    const { service, resolver } = createInvestigationHarness();
    await seedCheckpoint(service, 'debugger');
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver), 'ev-loc'), {
      mission: 'debugger',
    });
    const obs = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-loc', ['ev-loc']), {
      mission: 'debugger',
    });
    const hyp = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-loc-hyp'), {
      mission: 'debugger',
    });
    const report = await writeReadyReport(service, {
      mission: 'debugger',
      source: obs,
      claimIds: ['claim-loc'],
      evidenceIds: ['ev-loc'],
    });
    const base = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      verificationTarget: 'observed_evidence' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      evidenceRefs: [reportRef(report)],
      finalAnswerText: 'Localized the failing binding cleanly.',
      service,
    };
    // No counted review: the denial says what binding makes one count, not only what it must read.
    await expect(async () => await enforceMissionTurnReadiness({ ...base, independentReviews: [] })).rejects.toThrow(
      /No independent review counts.*independentOfTaskIds/,
    );
    await expect(
      async () => await enforceMissionTurnReadiness({ ...base, independentReviews: [[reportRef(obs)]] }),
    ).rejects.toThrow(/not been read by any completed independent review/);
    await expect(
      (async () =>
        await assertMissionTurnCompletion({ ...base, independentReviews: [[reportRef(obs), reportRef(ev)]] }))(),
    ).resolves.not.toThrow();

    // Even when verificationTarget is observed_evidence, a report with a causal claim cannot bypass S-CAUSAL-01/receipts.
    const hypReport = await writeReadyReport(service, {
      mission: 'debugger',
      source: hyp,
      claimIds: ['claim-loc-hyp'],
    });
    await expect(
      async () =>
        await enforceMissionTurnReadiness({
          ...base,
          evidenceRefs: [reportRef(hypReport)],
          independentReviews: [[reportRef(hyp)]],
        }),
    ).rejects.toThrow(/non-stale observed evidence/);
  });

  it('enforces independent verifier reads symmetrically on Analyzer and Optimizer', async () => {
    const { service, resolver } = createInvestigationHarness();
    for (const mission of ['analyzer', 'optimizer'] as const) {
      const h = createInvestigationHarness();
      await seedCheckpoint(h.service, mission);
      const extras = await seedMissionMethod(h.service, h.resolver, mission);
      const report = await writeReadyReport(h.service, {
        mission,
        source: extras.claim,
        claimIds: extras.claimIds,
        evidenceIds: extras.evidenceIds,
        experimentIds: extras.experimentIds,
      });
      await expect(
        async () =>
          await enforceMissionTurnReadiness({
            profileId: 'general',
            completionContract: 'investigation-report',
            investigationMission: mission,
            sessionId: SESSION_ID,
            disposition: 'completed',
            evidenceRefs: [reportRef(report)],
            independentReviews: [],
            service: h.service,
          }),
      ).rejects.toThrow(/No independent review counts/);
    }
    expect(service).toBeDefined();
    expect(resolver).toBeDefined();
  });

  it('delivers a ready report under partial disposition', async () => {
    const { service, resolver } = createInvestigationHarness();
    await seedCheckpoint(service, 'debugger');
    const claim = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-ready-partial', ['ev-p']), {
      mission: 'debugger',
    });
    // Seed evidence before writing ready report
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver), 'ev-p'), {
      mission: 'debugger',
    });
    expect(ev.manifest.kind).toBe('evidence');
    const report = await writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: ['claim-ready-partial'],
    });
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'general',
        completionContract: 'investigation-report',
        investigationMission: 'debugger',
        sessionId: SESSION_ID,
        disposition: 'partial',
        evidenceRefs: [reportRef(report)],
        finalAnswerText: 'Delivered ready localization report under partial budget.',
        service,
      }),
    ).toEqual(reportRef(report));
  });

  it(
    'rejects an Optimizer declaration when no ready report has a qualifying experiment',
    { timeout: 15_000 },
    async () => {
      const { service } = createInvestigationHarness();
      await seedCheckpoint(service, 'optimizer');
      const claim = await seedHypothesis(service, 'optimizer');
      const report = await writeReadyReport(service, {
        mission: 'optimizer',
        source: claim,
        claimIds: ['claim-optimizer'],
      });
      await expect(
        async () =>
          await enforceMissionTurnReadiness({
            profileId: 'general',
            completionContract: 'investigation-report',
            investigationMission: 'optimizer',
            sessionId: SESSION_ID,
            disposition: 'completed',
            evidenceRefs: [reportRef(report)],
            service,
          }),
      ).rejects.toThrow(/Optimizer completion requires/);
    },
  );

  it('does not treat an ordinary Mission reply as completed', async () => {
    const { service } = createInvestigationHarness();
    expect(
      await enforceMissionTurnCompletion({
        profileId: 'debugger',
        completionContract: 'investigation-report',
        investigationMission: 'debugger',
        sessionId: SESSION_ID,
        finalAnswerText: 'still planning',
        service,
      }),
    ).toBeUndefined();
  });
});

async function seedMissionMethod(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  resolver: ReturnType<typeof createInvestigationHarness>['resolver'],
  mission: (typeof MISSIONS)[number],
  result?: ExperimentRecord['result'],
) {
  if (mission === 'analyzer') {
    const ev = await writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), { mission });
    const observed = await writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer'), { mission });
    const reconstructed = await writeDraft(
      service,
      'claim',
      derivedStructureClaim('ws-baseline', 'claim-analyzer-recon'),
      {
        mission,
      },
    );
    const authoring = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-analyzer-auth'), {
      mission,
    });
    return {
      claim: observed,
      claimIds: ['claim-analyzer', 'claim-analyzer-recon', 'claim-analyzer-auth'],
      evidenceIds: [],
      experimentIds: [],
      independentReviews: [[reportRef(observed), reportRef(reconstructed), reportRef(authoring), reportRef(ev)]],
    };
  }
  const claim = await writeDraft(service, 'claim', hypothesisClaim('ws-baseline', `claim-${mission}`), { mission });
  const note = seedNote(resolver);
  await writeDraft(service, 'world_state', exclusiveWorld('ws-var'), { mission });
  await writeDraft(service, 'world_state', baselineWorld('ws-restored'), { mission });
  await writeDraft(service, 'evidence', { ...evidenceOf('ws-restored', note, 'ev-verify'), mission }, { mission });
  const experiment = await writeDraft(
    service,
    'experiment',
    {
      ...recordedExperiment({
        experimentId: 'exp-method',
        hypothesisClaimId: `claim-${mission}`,
        baselineWorldStateId: 'ws-baseline',
        variantWorldStateId: 'ws-var',
        restoredWorldStateId: 'ws-restored',
        verifyEvidenceIds: ['ev-verify'],
        protocolKind: 'A-B-A',
      }),
      ...(result && { result }),
    },
    { mission },
  );
  const source =
    mission === 'debugger'
      ? await writeDraft(
          service,
          'claim',
          {
            ...hypothesisClaim('ws-baseline', 'claim-cause'),
            statement: 'Replacing the shader changed the measured output at E1.',
            claimKind: 'causal_conclusion',
            epistemic: 'derived',
            verification: 'replay_counterfactual',
            experimentId: 'exp-method',
          } satisfies ClaimRecord,
          { mission },
        )
      : claim;
  const measured = (experiment.record as ExperimentRecord).executionEvidence!;
  return {
    claim: source,
    claimIds: [(source.record as ClaimRecord).claimId],
    evidenceIds: ['ev-verify'],
    experimentIds: ['exp-method'],
    independentReviews: [
      [
        reportRef(source),
        reportRef(experiment),
        ...[measured.baseline, measured.variant].map((ref) => ({ uri: ref.uri, hash: ref.expectedHash })),
      ],
    ],
  };
}
