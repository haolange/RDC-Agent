import {
  defaultVerificationTarget,
  type ClaimRecord,
  type ExperimentRecord,
  type InvestigationReport,
  type InvestigationVerificationTarget,
} from '@shared/types/renderdocInvestigation';
import { hashesEqual } from './investigationHash';
import { isCausalOrCounterfactualClaim, type InvestigationLookup } from './investigationInvariants';
import type { CompletionArtifactRef } from '../sessions/run/executionOffer';
import type { InvestigationArtifactService } from './InvestigationArtifactService';

type IndependentReads = readonly (readonly CompletionArtifactRef[])[];

function resolveReportClaims(
  report: InvestigationReport,
  lookup: Pick<InvestigationLookup, 'getClaim'>,
): ClaimRecord[] {
  return report.claimIds
    .map((claimId) => lookup.getClaim(claimId))
    .filter((claim): claim is ClaimRecord => claim !== null);
}

function causalSourceEntries(
  claim: ClaimRecord,
  expId: string,
  lookup: InvestigationLookup,
  service: InvestigationArtifactService,
  sessionId: string,
) {
  const sourceIds = claim.compactProvenance?.length
    ? claim.compactProvenance.map((entry) => entry.sourceClaimId)
    : [claim.claimId];
  return sourceIds.flatMap((sourceClaimId) => {
    const source = lookup.getClaim(sourceClaimId);
    if (
      !source ||
      !isCausalOrCounterfactualClaim(source) ||
      source.experimentId !== expId ||
      source.verification !== 'replay_counterfactual'
    )
      return [];
    const version = service.currentRecordVersion(sessionId, 'claim', sourceClaimId);
    return version ? [version] : [];
  });
}

function experimentReadingsCovered(
  seen: Map<string, string>,
  entry: { contentUri: string; contentHash: string },
  exp: ExperimentRecord,
  service: InvestigationArtifactService,
  sessionId: string,
): boolean {
  const matches = (uri: string, hash: string) => hashesEqual(seen.get(uri) ?? '', hash);
  if (!matches(entry.contentUri, entry.contentHash)) return false;
  if (!exp.executionEvidence) return false;
  const { baseline, variant } = exp.executionEvidence;
  if (matches(baseline.uri, baseline.expectedHash) && matches(variant.uri, variant.expectedHash)) return true;
  const { before, after } = exp.visualValidation ?? {};
  if (!before || !after || before === after || !seen.has(before) || !seen.has(after)) return false;
  return (
    service.matchesMeasuredImage(sessionId, baseline, before, seen.get(before)!) &&
    service.matchesMeasuredImage(sessionId, variant, after, seen.get(after)!)
  );
}

function claimReadsCovered(
  claim: ClaimRecord,
  seen: Map<string, string>,
  lookup: InvestigationLookup,
  service: InvestigationArtifactService,
  sessionId: string,
): boolean {
  const matches = (uri: string, hash: string) => hashesEqual(seen.get(uri) ?? '', hash);
  if (claim.compactProvenance?.length) {
    const sources = claim.compactProvenance.flatMap(({ sourceClaimId }) => {
      const version = service.currentRecordVersion(sessionId, 'claim', sourceClaimId);
      const record = lookup.getClaim(sourceClaimId);
      return version && record ? [{ version, record }] : [];
    });
    if (!sources.length) return false;
    if (!sources.some(({ version }) => matches(version.contentUri, version.contentHash))) return false;
    return sources.every(
      ({ record }) =>
        record.epistemic !== 'observed' ||
        (record.evidenceIds ?? []).every((evId) => {
          const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
          return Boolean(ev && matches(ev.contentUri, ev.contentHash));
        }),
    );
  }
  const version = service.currentRecordVersion(sessionId, 'claim', claim.claimId);
  if (!version || !matches(version.contentUri, version.contentHash)) return false;
  if (claim.epistemic === 'observed') {
    return (claim.evidenceIds ?? []).every((evId) => {
      const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
      return Boolean(ev && matches(ev.contentUri, ev.contentHash));
    });
  }
  return true;
}

function causalMethodGap(
  causes: ClaimRecord[],
  report: InvestigationReport,
  service: InvestigationArtifactService,
  sessionId: string,
  lookup: InvestigationLookup,
) {
  const checked: Array<{
    exp: ExperimentRecord;
    entry: NonNullable<ReturnType<InvestigationArtifactService['currentRecordVersion']>>;
    sourceEntries: NonNullable<ReturnType<InvestigationArtifactService['currentRecordVersion']>>[];
  }> = [];
  for (const claim of causes) {
    if (
      claim.verification !== 'replay_counterfactual' ||
      !claim.experimentId ||
      !report.experimentIds.includes(claim.experimentId)
    )
      return {
        gap: 'Include the verified causal claim and its experimentId in report.experimentIds.',
        checked: [],
      };
    const entry = service.currentRecordVersion(sessionId, 'experiment', claim.experimentId);
    if (!entry)
      return { gap: `The current ${report.mission} experiment ${claim.experimentId} is missing.`, checked: [] };
    const experiment = service.readRecord(sessionId, entry.artifactId);
    if (experiment.manifest.mission !== report.mission)
      return { gap: `Experiment ${claim.experimentId} belongs to a different Mission.`, checked: [] };
    const exp = experiment.record as ExperimentRecord;
    if (!exp.executionEvidence)
      return {
        gap: `Experiment ${exp.experimentId} must support the conclusion with signed execution evidence.`,
        checked: [],
      };
    const sourceEntries = causalSourceEntries(claim, exp.experimentId, lookup, service, sessionId);
    if (!sourceEntries.length)
      return { gap: `Cite a current causal source Claim verified by experiment ${exp.experimentId}.`, checked: [] };
    checked.push({ exp, entry, sourceEntries });
  }
  return { gap: undefined, checked };
}

/**
 * No review counts yet. Says what makes one count, because a verifier run without the binding (or bound to a source
 * Task that has run again since) leaves nothing here, and repeating it changes nothing.
 */
const NO_COUNTED_REVIEW =
  'No independent review counts for this result yet. A review counts only when it is a completed verifier Task whose executionRequirements.independentOfTaskIds names the Tasks that produced the cited records, run after their current executions. A verifier called without that binding, or bound to a source Task that has run again since, does not count. Create or update such a review Task, grant it the current Claims, Evidence, and Experiments cited by the report, and run it.';

/** Check that at least one independent verifier read the report's cited Claims, Evidence, and Experiments. */
export function verifyIndependentReportReads(
  report: InvestigationReport,
  service: InvestigationArtifactService,
  sessionId: string,
  reviews: IndependentReads,
): string | undefined {
  const lookup = service.createLookup(sessionId);
  const claims = resolveReportClaims(report, lookup);
  const causes = claims.filter(isCausalOrCounterfactualClaim);
  const reads = reviews.map((refs) => new Map(refs.map(({ uri, hash }) => [uri, hash])));

  const { gap, checked } = causalMethodGap(causes, report, service, sessionId, lookup);
  if (gap) return gap;

  const extraExperiments: Array<{
    exp: ExperimentRecord;
    entry: NonNullable<ReturnType<InvestigationArtifactService['currentRecordVersion']>>;
  }> = [];
  for (const expId of report.experimentIds) {
    if (checked.some((item) => item.exp.experimentId === expId)) continue;
    const entry = service.currentRecordVersion(sessionId, 'experiment', expId);
    if (!entry) return `The current experiment ${expId} is missing.`;
    const exp = service.readRecord(sessionId, entry.artifactId).record as ExperimentRecord;
    if (!exp.executionEvidence) {
      return `Experiment ${exp.experimentId} must support the conclusion with signed execution evidence.`;
    }
    extraExperiments.push({ exp, entry });
  }

  const covered = reads.some((seen) => {
    const matches = (uri: string, hash: string) => hashesEqual(seen.get(uri) ?? '', hash);
    for (const item of checked) {
      if (!item.sourceEntries.some((source) => matches(source.contentUri, source.contentHash))) return false;
      if (!experimentReadingsCovered(seen, item.entry, item.exp, service, sessionId)) return false;
    }
    for (const item of extraExperiments) {
      if (!experimentReadingsCovered(seen, item.entry, item.exp, service, sessionId)) return false;
    }
    if (!claims.every((claim) => claimReadsCovered(claim, seen, lookup, service, sessionId))) return false;
    if (report.experimentIds.length === 0) {
      const evidenceCovered = report.evidenceIds.every((evId) => {
        const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
        return Boolean(ev && matches(ev.contentUri, ev.contentHash));
      });
      if (!evidenceCovered) return false;
    }
    return true;
  });

  if (!covered) {
    if (reads.length === 0) return NO_COUNTED_REVIEW;
    const firstCausal = checked[0];
    if (firstCausal) {
      return `Independent verifier must read the current source Claim or ClaimSet, experiment ${firstCausal.exp.experimentId}, and its original baseline and variant measurements or images. Grant those references and review the current result.`;
    }
    return 'Independent verifier must read the current Claims, Evidence, and Experiments cited by the report. Grant those references and review the current result.';
  }
  return undefined;
}

function hasObservedEvidenceBacking(
  report: InvestigationReport,
  claims: ClaimRecord[],
  lookup: InvestigationLookup,
): boolean {
  const citedEvidenceIds = new Set<string>(report.evidenceIds);
  for (const claim of claims) {
    if (claim.epistemic === 'observed') {
      for (const id of claim.evidenceIds ?? []) citedEvidenceIds.add(id);
    }
    for (const provenance of claim.compactProvenance ?? []) {
      const source = lookup.getClaim(provenance.sourceClaimId);
      if (source?.epistemic === 'observed') {
        for (const id of source.evidenceIds ?? []) citedEvidenceIds.add(id);
      }
    }
  }
  if (!citedEvidenceIds.size) return false;
  let hasNonStaleObserved = false;
  for (const evidenceId of citedEvidenceIds) {
    const ev = lookup.getEvidence(evidenceId);
    if (!ev || ev.stale) return false;
    if (ev.epistemicStatus === 'observed') hasNonStaleObserved = true;
  }
  return hasNonStaleObserved;
}

/** Bind the conclusion the report actually makes to the experiment and the evidence an independent execution read. */
export function debuggerCompletionGap(
  report: InvestigationReport,
  service: InvestigationArtifactService,
  sessionId: string,
  reviews: IndependentReads,
  verificationTarget?: InvestigationVerificationTarget,
): string | undefined {
  const lookup = service.createLookup(sessionId);
  const claims = resolveReportClaims(report, lookup);
  const causes = claims.filter(isCausalOrCounterfactualClaim);
  const effectiveTarget = verificationTarget ?? defaultVerificationTarget('debugger');
  if (effectiveTarget === 'causal_counterfactual' && !causes.length) {
    return 'Debugger completion requires a causal conclusion linked to its replay experiment. Localization alone is a partial result.';
  }
  if (effectiveTarget === 'observed_evidence' && !causes.length) {
    if (!claims.length || !hasObservedEvidenceBacking(report, claims, lookup)) {
      return 'Debugger observed-evidence completion requires at least one resolvable claim backed by non-stale observed evidence.';
    }
  }
  return verifyIndependentReportReads(report, service, sessionId, reviews);
}
