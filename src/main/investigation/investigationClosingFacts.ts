import {
  bareInvestigationHash,
  type ChallengeImpact,
  type ChallengeRecord,
  type ClaimRecord,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationArtifactKind,
  type InvestigationReport,
  type MissionCheckpoint,
} from '@shared/types/renderdocInvestigation';
import type { InvestigationArtifactService } from './InvestigationArtifactService';

const clip = (text: string | undefined, max: number): string | undefined =>
  text === undefined ? undefined : text.length > max ? `${text.slice(0, max)}…[clipped]` : text;

const clipImpact = (impact: ChallengeImpact): ChallengeImpact => ({
  ...(impact.overturns ? { overturns: clip(impact.overturns, 600) } : {}),
  ...(impact.nextStep ? { nextStep: clip(impact.nextStep, 600) } : {}),
});

/** One stored version: what the closing-review work state compares, never the record's text. */
export interface InvestigationRecordVersion {
  artifactId: string;
  kind: InvestigationArtifactKind;
  status: string;
  contentHash: string;
}

/**
 * The investigation's own records, structured for a closing review: the latest active checkpoint, open Challenges
 * with their required follow-up, claims with their decisions, experiments with whether a signed intervention is
 * still open, evidence with the exact content it rests on, and reports. Lists are newest first. These are facts the
 * Agent and its reviewers wrote; nothing here judges whether more work is worth doing.
 */
export interface InvestigationClosingFacts {
  versions: InvestigationRecordVersion[];
  counts: Record<string, number>;
  checkpoint: (MissionCheckpoint & { artifactId: string; status: string }) | null;
  openChallenges: Array<{
    challengeId: string;
    target: string;
    challengeKind: string;
    statement: string;
    requiredFollowUp?: string;
    impact?: ChallengeImpact;
  }>;
  claims: Array<{
    claimId: string;
    claimKind: string;
    statement: string;
    epistemic: string;
    verification: string;
    evidenceIds: string[];
    decision?: { verdict: string; reason: string };
  }>;
  experiments: Array<{
    experimentId: string;
    hypothesisClaimId: string;
    status: string;
    result?: { summary: string; accepted: boolean };
    rollback: { executed: boolean; baselineRestored: boolean };
    signedInterventionOpen: boolean;
  }>;
  evidence: Array<{
    evidenceId: string;
    observationKind: string;
    summary: string;
    epistemicStatus: string;
    stale: boolean;
    artifactRefs: Array<{ uri: string; hash: string }>;
  }>;
  reports: Array<{
    artifactId: string;
    status: string;
    title: string;
    summary: string;
    limitations?: string;
    contentUri: string;
    contentHash: string;
  }>;
}

const isActive = (status: string) => status === 'ready' || status === 'draft';

export function collectInvestigationClosingFacts(
  service: InvestigationArtifactService,
  sessionId: string,
): InvestigationClosingFacts {
  const reads = service
    .readGraphRecords(sessionId)
    .sort((left, right) => right.manifest.createdAt.localeCompare(left.manifest.createdAt));
  const counts: Record<string, number> = {};
  for (const { manifest } of reads)
    counts[`${manifest.kind}:${manifest.status}`] = (counts[`${manifest.kind}:${manifest.status}`] ?? 0) + 1;
  const active = reads.filter(({ manifest }) => isActive(manifest.status));
  const ofKind = <T>(kind: string) =>
    active.filter(({ manifest }) => manifest.kind === kind).map((read) => ({ ...read, record: read.record as T }));
  const experiments = ofKind<ExperimentRecord>('experiment');
  const pending = experiments.filter(({ record }) => record.status === 'designed' || record.status === 'running');
  const intervened = new Set(
    pending.length
      ? service
          .signedExperimentCalls(sessionId, new Set(pending.map(({ record }) => record.experimentId)))
          .filter(({ kind }) => kind === 'intervention')
          .map(({ experimentId }) => experimentId)
      : [],
  );
  const checkpoint = ofKind<MissionCheckpoint>('checkpoint')[0];
  return {
    versions: reads.map(({ manifest, contentHash }) => ({
      artifactId: manifest.artifactId,
      kind: manifest.kind,
      status: manifest.status,
      contentHash,
    })),
    counts,
    checkpoint: checkpoint
      ? {
          ...checkpoint.record,
          unresolvedFrontier: clip(checkpoint.record.unresolvedFrontier, 4000),
          artifactId: checkpoint.manifest.artifactId,
          status: checkpoint.manifest.status,
        }
      : null,
    openChallenges: ofKind<ChallengeRecord>('challenge')
      .filter(({ record }) => record.status === 'open')
      .map(({ record }) => ({
        challengeId: record.challengeId,
        target: `${record.targetRef.type} ${record.targetRef.id}`,
        challengeKind: record.challengeKind,
        statement: clip(record.statement, 1000)!,
        ...(record.requiredFollowUp ? { requiredFollowUp: clip(record.requiredFollowUp, 1000) } : {}),
        ...(record.impact ? { impact: clipImpact(record.impact) } : {}),
      })),
    claims: ofKind<ClaimRecord>('claim').map(({ record }) => ({
      claimId: record.claimId,
      claimKind: record.claimKind,
      statement: clip(record.statement, 1000)!,
      epistemic: record.epistemic,
      verification: record.verification,
      evidenceIds: record.evidenceIds ?? [],
      ...(record.decision ? { decision: { verdict: record.decision.verdict, reason: record.decision.reason } } : {}),
    })),
    experiments: experiments.map(({ record }) => ({
      experimentId: record.experimentId,
      hypothesisClaimId: record.hypothesisClaimId,
      status: record.status,
      ...(record.result
        ? { result: { summary: clip(record.result.summary, 600)!, accepted: record.result.accepted } }
        : {}),
      rollback: { executed: record.rollback.executed, baselineRestored: record.rollback.baselineRestored },
      signedInterventionOpen: intervened.has(record.experimentId),
    })),
    evidence: ofKind<EvidenceRecord>('evidence').map(({ record }) => ({
      evidenceId: record.evidenceId,
      observationKind: record.observationKind,
      summary: clip(record.summary, 300)!,
      epistemicStatus: record.epistemicStatus,
      stale: record.stale,
      artifactRefs: record.artifactRefs.map((ref) => ({
        uri: ref.uri,
        hash: bareInvestigationHash(ref.expectedHash),
      })),
    })),
    reports: ofKind<InvestigationReport>('report').map(({ manifest, record, contentUri, contentHash }) => ({
      artifactId: manifest.artifactId,
      status: manifest.status,
      title: record.title,
      summary: clip(record.summary, 1000)!,
      ...(record.reportContract ? { limitations: clip(record.reportContract.limitations, 1000) } : {}),
      contentUri,
      contentHash: bareInvestigationHash(contentHash),
    })),
  };
}
