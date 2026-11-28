import { hashesEqual } from './investigationHash';
import { isCausalOrCounterfactualClaim } from './investigationInvariants';
import type { ExperimentRecord, InvestigationReport } from '@shared/types/renderdocInvestigation';
import type { CompletionArtifactRef } from '../sessions/run/executionOffer';
import type { InvestigationArtifactService } from './InvestigationArtifactService';

type IndependentReads = readonly (readonly CompletionArtifactRef[])[];

/** Bind the conclusion the report actually makes to the experiment and the evidence an independent execution read. */
export function debuggerCompletionGap(
  report: InvestigationReport,
  service: InvestigationArtifactService,
  sessionId: string,
  reviews: IndependentReads,
): string | undefined {
  const causes = report.claims.filter(isCausalOrCounterfactualClaim);
  if (!causes.length)
    return 'Debugger completion requires a projected causal conclusion linked to its replay experiment. Localization alone is a partial result.';
  const lookup = service.createLookup(sessionId);
  const reads = reviews.map((refs) => new Map(refs.map(({ uri, hash }) => [uri, hash])));
  for (const claim of causes) {
    if (
      claim.verification !== 'replay_counterfactual' ||
      !claim.experimentId ||
      !report.experimentIds.includes(claim.experimentId)
    )
      return 'Project the verified causal source and include its experimentId in report.experimentIds.';
    const entry = service.currentRecordVersion(sessionId, 'experiment', claim.experimentId);
    if (!entry) return `The current Debugger experiment ${claim.experimentId} is missing.`;
    const experiment = service.readRecord(sessionId, entry.artifactId);
    if (experiment.manifest.mission !== 'debugger')
      return `Experiment ${claim.experimentId} belongs to a different Mission.`;
    const exp = experiment.record as ExperimentRecord;
    if (!exp.executionEvidence || exp.result?.accepted === false)
      return `Experiment ${exp.experimentId} must support the conclusion with signed execution evidence.`;
    const { baseline, variant } = exp.executionEvidence;
    const sourceEntries = (claim.compactProvenance ?? []).flatMap(({ sourceClaimId }) => {
      const source = lookup.getClaim(sourceClaimId);
      if (
        !source ||
        !isCausalOrCounterfactualClaim(source) ||
        source.experimentId !== exp.experimentId ||
        source.verification !== 'replay_counterfactual'
      )
        return [];
      const version = service.currentRecordVersion(sessionId, 'claim', sourceClaimId);
      return version ? [version] : [];
    });
    if (!sourceEntries.length)
      return `Project a current causal source Claim verified by experiment ${exp.experimentId}.`;
    const covered = reads.some((seen) => {
      const matches = (uri: string, hash: string) => hashesEqual(seen.get(uri) ?? '', hash);
      if (
        !matches(entry.contentUri, entry.contentHash) ||
        !sourceEntries.some((source) => matches(source.contentUri, source.contentHash))
      )
        return false;
      if (matches(baseline.uri, baseline.expectedHash) && matches(variant.uri, variant.expectedHash)) return true;
      const { before, after } = exp.visualValidation ?? {};
      if (!before || !after || before === after || !seen.has(before) || !seen.has(after)) return false;
      return (
        service.matchesMeasuredImage(sessionId, baseline, before, seen.get(before)!) &&
        service.matchesMeasuredImage(sessionId, variant, after, seen.get(after)!)
      );
    });
    if (!covered)
      return `Independent verifier must read the current source Claim or ClaimSet, experiment ${exp.experimentId}, and its original baseline and variant measurements or images. Grant those references and review the current result.`;
  }
  return undefined;
}
