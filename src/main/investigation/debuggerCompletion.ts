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
type MergedReads = Map<string, Set<string>>;

function collectMergedReads(reviews: IndependentReads): MergedReads {
  const merged: MergedReads = new Map();
  for (const refs of reviews) {
    for (const { uri, hash } of refs) {
      let hashes = merged.get(uri);
      if (!hashes) {
        hashes = new Set();
        merged.set(uri, hashes);
      }
      hashes.add(hash);
    }
  }
  return merged;
}

function hasReadHash(seen: MergedReads, uri: string, expectedHash: string): boolean {
  const hashes = seen.get(uri);
  if (!hashes) return false;
  for (const candidate of hashes) {
    if (hashesEqual(candidate, expectedHash)) return true;
  }
  return false;
}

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

function missingExperimentReads(
  seen: MergedReads,
  entry: { contentUri: string; contentHash: string },
  exp: ExperimentRecord,
  service: InvestigationArtifactService,
  sessionId: string,
): string[] {
  const missing: string[] = [];
  if (!hasReadHash(seen, entry.contentUri, entry.contentHash)) {
    missing.push(`experiment ${exp.experimentId} (${entry.contentUri})`);
  }
  if (!exp.executionEvidence) {
    missing.push(`experiment ${exp.experimentId} executionEvidence`);
    return missing;
  }
  const { baseline, variant } = exp.executionEvidence;
  const directCovered =
    hasReadHash(seen, baseline.uri, baseline.expectedHash) && hasReadHash(seen, variant.uri, variant.expectedHash);
  if (directCovered) return missing;

  const { before, after } = exp.visualValidation ?? {};
  const beforeHashes = before ? seen.get(before) : undefined;
  const afterHashes = after ? seen.get(after) : undefined;
  const beforeCovered =
    hasReadHash(seen, baseline.uri, baseline.expectedHash) ||
    Boolean(
      before &&
      after &&
      before !== after &&
      beforeHashes &&
      [...beforeHashes].some((hash) => service.matchesMeasuredImage(sessionId, baseline, before, hash)),
    );
  const variantCovered =
    hasReadHash(seen, variant.uri, variant.expectedHash) ||
    Boolean(
      before &&
      after &&
      before !== after &&
      afterHashes &&
      [...afterHashes].some((hash) => service.matchesMeasuredImage(sessionId, variant, after, hash)),
    );
  if (!beforeCovered) missing.push(`experiment ${exp.experimentId} baseline (${baseline.uri})`);
  if (!variantCovered) missing.push(`experiment ${exp.experimentId} variant (${variant.uri})`);
  return missing;
}

function missingClaimReads(
  claim: ClaimRecord,
  seen: MergedReads,
  lookup: InvestigationLookup,
  service: InvestigationArtifactService,
  sessionId: string,
): string[] {
  const missing: string[] = [];
  if (claim.compactProvenance?.length) {
    const sources = claim.compactProvenance.flatMap(({ sourceClaimId }) => {
      const version = service.currentRecordVersion(sessionId, 'claim', sourceClaimId);
      const record = lookup.getClaim(sourceClaimId);
      return version && record ? [{ version, record }] : [];
    });
    if (!sources.length) {
      missing.push(`source claims of ${claim.claimId}`);
      return missing;
    }
    if (!sources.some(({ version }) => hasReadHash(seen, version.contentUri, version.contentHash))) {
      missing.push(...sources.map(({ version, record }) => `source claim ${record.claimId} (${version.contentUri})`));
    }
    for (const { record } of sources) {
      if (record.epistemic !== 'observed') continue;
      for (const evId of record.evidenceIds ?? []) {
        const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
        if (!ev || !hasReadHash(seen, ev.contentUri, ev.contentHash)) {
          missing.push(`evidence ${evId} (${ev?.contentUri ?? 'missing'})`);
        }
      }
    }
    return missing;
  }
  const version = service.currentRecordVersion(sessionId, 'claim', claim.claimId);
  if (!version || !hasReadHash(seen, version.contentUri, version.contentHash)) {
    missing.push(`claim ${claim.claimId} (${version?.contentUri ?? 'missing'})`);
  }
  if (claim.epistemic === 'observed') {
    for (const evId of claim.evidenceIds ?? []) {
      const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
      if (!ev || !hasReadHash(seen, ev.contentUri, ev.contentHash)) {
        missing.push(`evidence ${evId} (${ev?.contentUri ?? 'missing'})`);
      }
    }
  }
  return missing;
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
    const gap =
      claim.verification !== 'replay_counterfactual'
        ? `Causal Claim ${claim.claimId} has verification "${claim.verification}"; a cause in the report needs verification "replay_counterfactual" from a signed experiment, or the Claim narrowed to what was observed.`
        : !claim.experimentId
          ? `Causal Claim ${claim.claimId} names no experimentId; set it to the experiment that verified it.`
          : !report.experimentIds.includes(claim.experimentId)
            ? `The report cites causal Claim ${claim.claimId} but not its experiment ${claim.experimentId}; add it to report.experimentIds.`
            : undefined;
    if (gap || !claim.experimentId) return { gap: gap ?? '', checked: [] };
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
 * No review counts yet. Says what makes one count, because a verifier run without the binding leaves nothing here, and
 * repeating it changes nothing.
 */
const NO_COUNTED_REVIEW =
  'No independent review counts for this result yet. A review counts once a verifier Task whose executionRequirements.independentOfTaskIds names the Tasks that produced the cited records has settled completed. A verifier called without that binding does not count. Create or update such a review Task, grant it the Claims, Evidence and Experiments the report cites, and run it.';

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
  const seen = collectMergedReads(reviews);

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

  if (reviews.length === 0) return NO_COUNTED_REVIEW;

  const missing: string[] = [];
  for (const item of checked) {
    if (!item.sourceEntries.some((source) => hasReadHash(seen, source.contentUri, source.contentHash))) {
      missing.push(...item.sourceEntries.map((source) => `source claim (${source.contentUri})`));
    }
    missing.push(...missingExperimentReads(seen, item.entry, item.exp, service, sessionId));
  }
  for (const item of extraExperiments) {
    missing.push(...missingExperimentReads(seen, item.entry, item.exp, service, sessionId));
  }
  for (const claim of claims) {
    missing.push(...missingClaimReads(claim, seen, lookup, service, sessionId));
  }
  if (report.experimentIds.length === 0) {
    for (const evId of report.evidenceIds) {
      const ev = service.currentRecordVersion(sessionId, 'evidence', evId);
      if (!ev || !hasReadHash(seen, ev.contentUri, ev.contentHash)) {
        missing.push(`evidence ${evId} (${ev?.contentUri ?? 'missing'})`);
      }
    }
  }

  const uniqueMissing = Array.from(new Set(missing));
  if (uniqueMissing.length > 0) {
    return `The current version of these records has not been read by any completed independent review: ${uniqueMissing.join('; ')}. Dispatch the same review Task again with these URIs in inputArtifactRefs; what earlier reviews read still counts for everything else.`;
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
