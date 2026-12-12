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
import { RdcExecutionReceipts } from '../rdc/RdcExecutionReceipts';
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

function seedCheckpoint(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  mission: (typeof MISSIONS)[number],
) {
  writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission });
  return writeDraft(
    service,
    'checkpoint',
    sampleCheckpoint({
      checkpointId: `cp-${mission}`,
      currentWorldStateId: 'ws-baseline',
    }),
    { mission },
  );
}

function seedHypothesis(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  mission: (typeof MISSIONS)[number],
) {
  return writeDraft(service, 'claim', hypothesisClaim('ws-baseline', `claim-${mission}`), { mission });
}

const reportRef = (report: { contentUri: string; contentHash: string }) => ({
  uri: report.contentUri,
  hash: report.contentHash,
});

describe('missionCompletionContract', () => {
  it('requires the exact delivered draft to record checks waived by the authorizing user message', () => {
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
    const otherMission = writeDraft(
      service,
      'report',
      { ...sampleReport({ mission: 'debugger', claimIds: [] }), waivedChecks: [waiver] },
      {
        mission: 'debugger',
      },
    );
    const wrongUser = writeDraft(
      service,
      'report',
      {
        ...sampleReport({ mission: 'analyzer', claimIds: [] }),
        waivedChecks: [{ ...waiver, userMessageId: 'another-user-message' }],
      },
      { mission: 'analyzer' },
    );
    expect(() =>
      enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(otherMission), reportRef(wrongUser)] }),
    ).toThrow(/authorizing user message/);
    const overrideWithoutChecks = { userMessageId: 'human-stop' };
    expect(() =>
      enforceMissionTurnReadiness({
        ...input,
        userOverride: overrideWithoutChecks,
        evidenceRefs: [reportRef(wrongUser)],
      }),
    ).toThrow(/authorizing user message/);

    const report = writeDraft(
      service,
      'report',
      { ...sampleReport({ mission: 'analyzer', claimIds: [] }), waivedChecks: [waiver] },
      {
        mission: 'analyzer',
      },
    );
    const binding = reportRef(report);
    expect(() =>
      enforceMissionTurnReadiness({ ...input, evidenceRefs: [{ ...binding, hash: 'a'.repeat(64) }] }),
    ).toThrow(/draft report|contentHash/);
    expect(enforceMissionTurnCompletion({ ...input, evidenceRefs: [binding] })).toEqual(binding);
    expect(
      enforceMissionTurnCompletion({ ...input, userOverride: overrideWithoutChecks, evidenceRefs: [binding] }),
    ).toEqual(binding);
  });

  it('requires a draft after an actual measurement even before the model wraps it in an investigation record', () => {
    const { resolver, service } = createInvestigationHarness();
    const receipts = new RdcExecutionReceipts(resolver, () => 'test-receipt-key');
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
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/draft report/);
    const next = { ...input, investigationStartedAt: measurement.completedAt + 1 };
    expect(() => enforceMissionTurnReadiness(next)).not.toThrow();
    expect(() =>
      enforceMissionTurnReadiness({ ...next, evidenceRefs: [{ uri: ref.uri, hash: ref.expectedHash }] }),
    ).toThrow(/draft report/);
  });
  it('delivers a current draft for partial findings and permits an early stop without findings', () => {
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
    writeDraft(service, 'world_state', baselineWorld('baseline'), { mission: 'analyzer' });
    expect(enforceMissionTurnCompletion(input)).toBeUndefined();
    const evidence = writeDraft(service, 'evidence', evidenceOf('baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const earlyNextCycle = { ...input, investigationStartedAt: input.investigationStartedAt + 1 };
    expect(enforceMissionTurnCompletion(earlyNextCycle)).toBeUndefined();
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/investigation_write/);
    expect(() =>
      writeDraft(service, 'report', sampleReport({ mission: 'analyzer', claimIds: [] }), {
        mission: 'analyzer',
        artifactId: 'not/an-opaque-id',
      }),
    ).toThrow(/opaque investigation id/);
    expect(() => enforceMissionTurnCompletion({ ...input, evidenceRefs: [reportRef(evidence)] })).toThrow(
      /draft report/,
    );
    const report = writeDraft(service, 'report', sampleReport({ mission: 'analyzer', claimIds: [] }), {
      mission: 'analyzer',
    });
    const refs = { ...input, evidenceRefs: [reportRef(report)] };
    expect(() => enforceMissionTurnReadiness(refs)).not.toThrow();
    expect(enforceMissionTurnCompletion(refs)).toEqual(reportRef(report));
    expect(() => enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(evidence)] })).toThrow(
      /evidenceRefs/,
    );
    expect(() =>
      enforceMissionTurnReadiness({ ...earlyNextCycle, evidenceRefs: [reportRef(evidence), reportRef(report)] }),
    ).toThrow(/draft report/);
    const reviewed = writeDraft(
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
    expect(() => enforceMissionTurnCompletion(refs)).toThrow(/evidenceRefs/);
    const reviewedInput = { ...input, evidenceRefs: [reportRef(reviewed)] };
    expect(() => enforceMissionTurnReadiness(reviewedInput)).not.toThrow();
    expect(enforceMissionTurnCompletion(reviewedInput)).toEqual(reportRef(reviewed));
    expect(enforceMissionTurnCompletion({ ...input, disposition: 'blocked' })).toBeUndefined();
  });

  it('binds the exact declared report without requiring internal identifiers in the answer', () => {
    const { resolver, service } = createInvestigationHarness();
    seedCheckpoint(service, 'analyzer');
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const source = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-declared-report'), {
      mission: 'analyzer',
    });
    const report = writeReadyReport(service, {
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
    expect(() => enforceMissionTurnReadiness(input)).not.toThrow();
    expect(assertMissionTurnCompletion(input).reportArtifactId).toBe(report.manifest.artifactId);
    expect(
      assertMissionTurnCompletion({
        ...input,
        evidenceRefs: [{ uri: report.contentUri, hash: report.contentHash.slice(7) }],
      }).reportArtifactId,
    ).toBe(report.manifest.artifactId);
    const rework = writeDraft(service, 'report', report.record, {
      mission: 'analyzer',
      supersedes: report.manifest.artifactId,
    });
    expect(() => assertMissionTurnCompletion(input)).toThrow(/ready kind=report/);
    const reviewed = writeDraft(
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
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/evidenceRefs/);
    const reviewedInput = { ...input, evidenceRefs: [reportRef(reviewed)] };
    expect(() => enforceMissionTurnReadiness(reviewedInput)).not.toThrow();
    expect(enforceMissionTurnCompletion(reviewedInput)).toEqual(reportRef(reviewed));
  });

  it('rejects missing completion artifacts and references at declaration time', () => {
    const { service } = createInvestigationHarness();
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      service,
    };
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/dereferenceable MissionCheckpoint/);
    seedCheckpoint(service, 'debugger');
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/ready kind=report/);
    const claim = seedHypothesis(service, 'debugger');
    const report = writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: [(claim.record as ClaimRecord).claimId],
    });
    // Citing nothing binds the only ready report, which then fails its own content check.
    expect(() => enforceMissionTurnReadiness(input)).toThrow(/causal conclusion/);
    expect(() => enforceMissionTurnReadiness({ ...input, evidenceRefs: [reportRef(report)] })).toThrow(
      /Localization alone/,
    );
    expect(() =>
      assertMissionTurnCompletion({ ...input, evidenceRefs: [reportRef(report)], finalAnswerText: '  ' }),
    ).toThrow(/canonical final answer/);
    expect(() => enforceMissionTurnReadiness({ ...input, disposition: 'partial', sessionId: null })).not.toThrow();
  });

  it('reports a record that breaks an invariant on read as a completion denial, not a turn failure', () => {
    const { service } = createInvestigationHarness();
    const broken = Object.assign(Object.create(service), {
      list: () => {
        throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', 'S-CLAIM-01: projection no longer matches.');
      },
    });
    const input = {
      profileId: 'general',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      disposition: 'completed' as const,
      service: broken,
    };
    expect(() => enforceMissionTurnReadiness(input)).toThrow(
      expect.objectContaining({ code: 'MISSION_COMPLETION_DENIED', reason: 'record_invalid' }),
    );
  });

  it('does not constrain General', () => {
    expect(
      enforceMissionTurnCompletion({
        profileId: 'general',
        sessionId: SESSION_ID,
        finalAnswerText: 'done without artifacts',
      }),
    ).toBeUndefined();
    expect(() =>
      enforceMissionTurnCompletion({
        profileId: 'general',
        sessionId: null,
        finalAnswerText: '',
      }),
    ).not.toThrow();
  });

  it.each(MISSIONS)('%s can clarify an intent without claiming investigation completion', (profileId) => {
    expect(() =>
      enforceMissionTurnCompletion({
        profileId,
        completionContract: 'investigation-report',
        investigationMission: profileId,
        sessionId: SESSION_ID,
        finalAnswerText: 'What should this area look like?',
      }),
    ).not.toThrow();
    expect(() =>
      enforceMissionTurnCompletion({
        profileId,
        completionContract: 'investigation-report',
        investigationMission: profileId,
        sessionId: SESSION_ID,
        finalAnswerText: 'Done.',
        disposition: 'completed',
        service: createInvestigationHarness().service,
      }),
    ).toThrow(MissionCompletionError);
  });

  it('does not infer a mission from the profile id', () => {
    expect(
      enforceMissionTurnCompletion({
        profileId: 'debugger',
        sessionId: SESSION_ID,
        finalAnswerText: 'Done.',
        disposition: 'completed',
      }),
    ).toBeUndefined();
  });

  it.each(['partial', 'blocked', 'cancelled'] as const)(
    'allows honest %s without promoting a report',
    (disposition) => {
      expect(() =>
        enforceMissionTurnCompletion({
          profileId: 'debugger',
          completionContract: 'investigation-report',
          investigationMission: 'debugger',
          sessionId: SESSION_ID,
          finalAnswerText: 'Unresolved.',
          disposition,
        }),
      ).not.toThrow();
    },
  );

  it.each(MISSIONS)('%s cannot complete without a report', (mission) => {
    const { service } = createInvestigationHarness();
    seedCheckpoint(service, mission);
    expect(() =>
      assertMissionTurnCompletion({
        profileId: mission,
        completionContract: 'investigation-report',
        investigationMission: mission,
        sessionId: SESSION_ID,
        finalAnswerText: 'Mission finished in prose only.',
        service,
      }),
    ).toThrow(MissionCompletionError);
    try {
      assertMissionTurnCompletion({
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

  it.each(MISSIONS)('%s cannot complete without a checkpoint', (mission) => {
    const { service } = createInvestigationHarness();
    writeDraft(service, 'world_state', baselineWorld('ws-baseline'), { mission });
    const claim = seedHypothesis(service, mission);
    const report = writeReadyReport(service, {
      mission,
      source: claim,
      claimIds: [`claim-${mission}`],
    });
    const finalAnswer = `See ${report.manifest.artifactId} ${report.contentHash}`;
    expect(() =>
      assertMissionTurnCompletion({
        profileId: mission,
        completionContract: 'investigation-report',
        investigationMission: mission,
        sessionId: SESSION_ID,
        finalAnswerText: finalAnswer,
        service,
      }),
    ).toThrow(/missing_checkpoint|MISSION_COMPLETION_DENIED/);
    try {
      assertMissionTurnCompletion({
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

  it.each(MISSIONS)('%s requires the exact declared report and its current version', { timeout: 15_000 }, (mission) => {
    const { resolver, service } = createInvestigationHarness();
    seedCheckpoint(service, mission);
    const extras = seedMissionMethod(service, resolver, mission);
    const claim = extras.claim;
    const report = writeReadyReport(service, {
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
    expect(() => enforceMissionTurnReadiness({ ...base, evidenceRefs: [] })).not.toThrow();
    for (const evidenceRefs of [
      [{ ...reportRef(report), uri: 'session://investigation/records/other.json' }],
      [{ ...reportRef(report), hash: `sha256:${'0'.repeat(64)}` }],
    ]) {
      expect(() => enforceMissionTurnReadiness({ ...base, evidenceRefs })).toThrow(/evidenceRefs/);
      expect(() => assertMissionTurnCompletion({ ...base, evidenceRefs })).toThrow(/evidenceRefs/);
    }
    const receipt = assertMissionTurnCompletion({ ...base, evidenceRefs: [reportRef(report)] });
    expect(receipt.reportArtifactId).toBe(report.manifest.artifactId);
    expect(receipt.reportContentHash).toBe(report.contentHash);
    expect(receipt.checkpointId).toBe(`cp-${mission}`);
  });

  it('allows only the closed success status set', { timeout: 15_000 }, () => {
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
    seedCheckpoint(service, 'debugger');
    const claim = seedHypothesis(service, 'debugger');
    const report = writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: ['claim-debugger'],
      reportContract: sampleReportContract([claim.manifest.artifactId], { status: 'Pending' }),
    });
    expect(() =>
      enforceMissionTurnReadiness({
        profileId: 'debugger',
        completionContract: 'investigation-report',
        investigationMission: 'debugger',
        sessionId: SESSION_ID,
        disposition: 'completed',
        evidenceRefs: [reportRef(report)],
        service,
      }),
    ).toThrow(/report.status/);
    expect(() =>
      assertMissionTurnCompletion({
        profileId: 'debugger',
        completionContract: 'investigation-report',
        investigationMission: 'debugger',
        sessionId: SESSION_ID,
        finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
        evidenceRefs: [reportRef(report)],
        service,
      }),
    ).toThrow(/non_complete_status|MISSION_COMPLETION_DENIED/);
  });

  it('denies completion while a deliverable the approved plan lists is missing', () => {
    const { resolver, service } = createInvestigationHarness();
    seedCheckpoint(service, 'analyzer');
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), { mission: 'analyzer' });
    const observed = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer-obs'), {
      mission: 'analyzer',
    });
    const report = writeReadyReport(service, {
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
      () => enforceMissionTurnReadiness(input),
      () => assertMissionTurnCompletion({ ...input, finalAnswerText: 'Done.' }),
    ]) {
      expect(check).toThrow(MissionCompletionError);
      expect(check).toThrow(new RegExp(`visual_report.*${report.manifest.artifactId}`));
      try {
        check();
      } catch (error) {
        expect((error as MissionCompletionError).reason).toBe('missing_deliverable');
      }
    }
  });

  it('allows an appropriately scoped Analyzer report without inventing other explanation layers', () => {
    const { resolver, service } = createInvestigationHarness();
    seedCheckpoint(service, 'analyzer');
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), {
      mission: 'analyzer',
    });
    const observed = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer-obs'), {
      mission: 'analyzer',
    });
    const report = writeReadyReport(service, {
      mission: 'analyzer',
      source: observed,
      claimIds: ['claim-analyzer-obs'],
    });
    expect(() =>
      assertMissionTurnCompletion({
        profileId: 'analyzer',
        completionContract: 'investigation-report',
        investigationMission: 'analyzer',
        sessionId: SESSION_ID,
        finalAnswerText: `${report.manifest.artifactId} ${report.contentHash}`,
        evidenceRefs: [reportRef(report)],
        independentReviews: [[reportRef(observed), reportRef(ev)]],
        service,
      }),
    ).not.toThrow();
  });

  it(
    'blocks completion for an open Challenge against the reported source, not an unrelated finding',
    { timeout: 45_000 },
    () => {
      const { service, resolver } = createInvestigationHarness();
      seedCheckpoint(service, 'debugger');
      const { claim: source, experimentIds, independentReviews } = seedMissionMethod(service, resolver, 'debugger');
      const unrelated = writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-unrelated'));
      const unrelatedChallenge = writeDraft(
        service,
        'challenge',
        sampleChallenge({
          challengeId: 'unrelated-challenge',
          targetId: (unrelated.record as { claimId: string }).claimId,
        }),
      );
      const report = writeReadyReport(service, {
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
      expect(() => enforceMissionTurnReadiness(readiness)).not.toThrow();
      expect(() => assertMissionTurnCompletion(input)).not.toThrow();
      const challenge = writeDraft(
        service,
        'challenge',
        sampleChallenge({ challengeId: 'source-challenge', targetId: (source.record as { claimId: string }).claimId }),
      );
      expect(() => enforceMissionTurnReadiness(readiness)).toThrow('source-challenge');
      expect(() => assertMissionTurnCompletion(input)).toThrow('source-challenge');
      writeDraft(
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
      expect(service.readRecord(SESSION_ID, unrelatedChallenge.manifest.artifactId).record).toMatchObject({
        status: 'open',
      });
      expect(() => enforceMissionTurnReadiness(readiness)).not.toThrow();
      expect(() => assertMissionTurnCompletion(input)).not.toThrow();
    },
  );

  it('allows a declaration when another ready report satisfies the contract', { timeout: 15_000 }, () => {
    const { service, resolver } = createInvestigationHarness();
    seedCheckpoint(service, 'debugger');
    const { claim, experimentIds, independentReviews } = seedMissionMethod(service, resolver, 'debugger');
    const claimIds = [(claim.record as ClaimRecord).claimId];
    const pending = writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds,
      reportContract: sampleReportContract([claim.manifest.artifactId], { status: 'Pending' }),
    });
    const complete = writeReadyReport(service, { mission: 'debugger', source: claim, claimIds, experimentIds });
    const input = {
      profileId: 'debugger',
      completionContract: 'investigation-report' as const,
      investigationMission: 'debugger' as const,
      sessionId: SESSION_ID,
      independentReviews,
      service,
    };
    expect(() =>
      enforceMissionTurnReadiness({ ...input, disposition: 'completed', evidenceRefs: [reportRef(complete)] }),
    ).not.toThrow();
    expect(() =>
      assertMissionTurnCompletion({ ...input, evidenceRefs: [reportRef(pending)], finalAnswerText: 'Pending report.' }),
    ).toThrow(/report.status/);
    expect(() =>
      assertMissionTurnCompletion({
        ...input,
        evidenceRefs: [reportRef(complete)],
        finalAnswerText: 'Complete report.',
      }),
    ).not.toThrow();
  });

  it.each([
    new Error('unexpected report lookup failure'),
    new InvestigationError('INVESTIGATION_STORAGE_FAILED', 'report storage unavailable'),
  ])('propagates unexpected report validation failures instead of trying another report: %s', (failure) => {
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
    const service = {
      list: (_sessionId: string, filter: { kind: string }) =>
        filter.kind === 'checkpoint'
          ? [{ artifactId: 'checkpoint', status: 'draft' }]
          : filter.kind === 'report'
            ? [
                { artifactId: 'report-a', status: 'ready' },
                { artifactId: 'report-b', status: 'ready' },
              ]
            : [],
      readRecord: (_sessionId: string, artifactId: string) =>
        artifactId === 'checkpoint'
          ? { manifest: { artifactId, status: 'draft', mission: 'debugger' }, record: { checkpointId: 'checkpoint' } }
          : {
              manifest: { artifactId, status: 'ready', kind: 'report', mission: 'debugger' },
              contentUri: `session://investigation/records/${artifactId}.json`,
              contentHash: 'sha256:test',
              record,
            },
      createLookup: vi
        .fn()
        .mockImplementationOnce(() => {
          throw failure;
        })
        .mockReturnValue(lookup),
    } as unknown as InvestigationArtifactService;
    expect(() =>
      enforceMissionTurnReadiness({
        profileId: 'general',
        completionContract: 'investigation-report',
        investigationMission: 'debugger',
        sessionId: SESSION_ID,
        disposition: 'completed',
        evidenceRefs: [{ uri: 'session://investigation/records/report-b.json', hash: 'sha256:test' }],
        service,
      }),
    ).toThrow(failure.message);
  });

  it('accepts a reviewed effect when an experiment misses its prediction and requires review of the same evidence', () => {
    const { service, resolver } = createInvestigationHarness();
    seedCheckpoint(service, 'debugger');
    const { claimIds, experimentIds, independentReviews } = seedMissionMethod(service, resolver, 'debugger', {
      summary: 'The replacement changed the target and the control. The predicted target-only fix failed.',
      accepted: false,
    });
    const report = sampleReport({ mission: 'debugger', claimIds, experimentIds });
    const [source, experiment, baseline, variant] = independentReviews[0];
    expect(debuggerCompletionGap(report, service, SESSION_ID, independentReviews)).toBeUndefined();
    // Split reads across multiple independent verifier runs merge when hashes match.
    expect(
      debuggerCompletionGap(report, service, SESSION_ID, [
        [source, experiment],
        [baseline, variant],
      ]),
    ).toBeUndefined();
    // Incomplete reads name the exact missing references.
    expect(debuggerCompletionGap(report, service, SESSION_ID, [[source, experiment]])).toMatch(
      /not been read by any completed independent review:.*baseline.*variant.*inputArtifactRefs/i,
    );
    expect(
      debuggerCompletionGap(report, service, SESSION_ID, [
        [{ ...source, hash: '0'.repeat(64) }, experiment, baseline, variant],
      ]),
    ).toMatch(/not been read by any completed independent review/);
    expect(debuggerCompletionGap({ ...report, experimentIds: [] }, service, SESSION_ID, independentReviews)).toMatch(
      /experimentId/,
    );
  });

  it('allows observed_evidence debugger completion with verified independent reads while keeping S-CAUSAL-01 strict', () => {
    const { service, resolver } = createInvestigationHarness();
    seedCheckpoint(service, 'debugger');
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver), 'ev-loc'), {
      mission: 'debugger',
    });
    const obs = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-loc', ['ev-loc']), {
      mission: 'debugger',
    });
    const hyp = writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-loc-hyp'), {
      mission: 'debugger',
    });
    const report = writeReadyReport(service, {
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
    expect(() => enforceMissionTurnReadiness({ ...base, independentReviews: [] })).toThrow(
      /No independent review counts.*independentOfTaskIds/,
    );
    expect(() => enforceMissionTurnReadiness({ ...base, independentReviews: [[reportRef(obs)]] })).toThrow(
      /not been read by any completed independent review/,
    );
    expect(() =>
      assertMissionTurnCompletion({ ...base, independentReviews: [[reportRef(obs), reportRef(ev)]] }),
    ).not.toThrow();

    // Even when verificationTarget is observed_evidence, a report with a causal claim cannot bypass S-CAUSAL-01/receipts.
    const hypReport = writeReadyReport(service, {
      mission: 'debugger',
      source: hyp,
      claimIds: ['claim-loc-hyp'],
    });
    expect(() =>
      enforceMissionTurnReadiness({
        ...base,
        evidenceRefs: [reportRef(hypReport)],
        independentReviews: [[reportRef(hyp)]],
      }),
    ).toThrow(/non-stale observed evidence/);
  });

  it('enforces independent verifier reads symmetrically on Analyzer and Optimizer', () => {
    const { service, resolver } = createInvestigationHarness();
    for (const mission of ['analyzer', 'optimizer'] as const) {
      const h = createInvestigationHarness();
      seedCheckpoint(h.service, mission);
      const extras = seedMissionMethod(h.service, h.resolver, mission);
      const report = writeReadyReport(h.service, {
        mission,
        source: extras.claim,
        claimIds: extras.claimIds,
        evidenceIds: extras.evidenceIds,
        experimentIds: extras.experimentIds,
      });
      expect(() =>
        enforceMissionTurnReadiness({
          profileId: 'general',
          completionContract: 'investigation-report',
          investigationMission: mission,
          sessionId: SESSION_ID,
          disposition: 'completed',
          evidenceRefs: [reportRef(report)],
          independentReviews: [],
          service: h.service,
        }),
      ).toThrow(/No independent review counts/);
    }
    expect(service).toBeDefined();
    expect(resolver).toBeDefined();
  });

  it('delivers a ready report under partial disposition', () => {
    const { service, resolver } = createInvestigationHarness();
    seedCheckpoint(service, 'debugger');
    const claim = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-ready-partial', ['ev-p']), {
      mission: 'debugger',
    });
    // Seed evidence before writing ready report
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver), 'ev-p'), {
      mission: 'debugger',
    });
    expect(ev.manifest.kind).toBe('evidence');
    const report = writeReadyReport(service, {
      mission: 'debugger',
      source: claim,
      claimIds: ['claim-ready-partial'],
    });
    expect(
      enforceMissionTurnCompletion({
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

  it('rejects an Optimizer declaration when no ready report has a qualifying experiment', { timeout: 15_000 }, () => {
    const { service } = createInvestigationHarness();
    seedCheckpoint(service, 'optimizer');
    const claim = seedHypothesis(service, 'optimizer');
    const report = writeReadyReport(service, {
      mission: 'optimizer',
      source: claim,
      claimIds: ['claim-optimizer'],
    });
    expect(() =>
      enforceMissionTurnReadiness({
        profileId: 'general',
        completionContract: 'investigation-report',
        investigationMission: 'optimizer',
        sessionId: SESSION_ID,
        disposition: 'completed',
        evidenceRefs: [reportRef(report)],
        service,
      }),
    ).toThrow(/Optimizer completion requires/);
  });

  it('does not treat an ordinary Mission reply as completed', () => {
    const { service } = createInvestigationHarness();
    expect(
      enforceMissionTurnCompletion({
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

function seedMissionMethod(
  service: ReturnType<typeof createInvestigationHarness>['service'],
  resolver: ReturnType<typeof createInvestigationHarness>['resolver'],
  mission: (typeof MISSIONS)[number],
  result?: ExperimentRecord['result'],
) {
  if (mission === 'analyzer') {
    const ev = writeDraft(service, 'evidence', evidenceOf('ws-baseline', seedNote(resolver)), { mission });
    const observed = writeDraft(service, 'claim', observedClaim('ws-baseline', 'claim-analyzer'), { mission });
    const reconstructed = writeDraft(service, 'claim', derivedStructureClaim('ws-baseline', 'claim-analyzer-recon'), {
      mission,
    });
    const authoring = writeDraft(service, 'claim', hypothesisClaim('ws-baseline', 'claim-analyzer-auth'), { mission });
    return {
      claim: observed,
      claimIds: ['claim-analyzer', 'claim-analyzer-recon', 'claim-analyzer-auth'],
      evidenceIds: [],
      experimentIds: [],
      independentReviews: [[reportRef(observed), reportRef(reconstructed), reportRef(authoring), reportRef(ev)]],
    };
  }
  const claim = writeDraft(service, 'claim', hypothesisClaim('ws-baseline', `claim-${mission}`), { mission });
  const note = seedNote(resolver);
  writeDraft(service, 'world_state', exclusiveWorld('ws-var'), { mission });
  writeDraft(service, 'world_state', baselineWorld('ws-restored'), { mission });
  writeDraft(service, 'evidence', { ...evidenceOf('ws-restored', note, 'ev-verify'), mission }, { mission });
  const experiment = writeDraft(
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
      ? writeDraft(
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
