/**
 * reviewMaterials — what an independent review needs in hand for each kind of subject, defined once. The delegation
 * entry checks a review's subjects against it before any child runs; skeptic-review names the same materials in its
 * checks, which a test keeps in step.
 */

import { isCausalOrCounterfactualClaim, type InvestigationLookup } from './investigationInvariants';
import type { InvestigationSubject } from './investigationSubjects';
import type { ClaimRecord, EvidenceRecord, ExperimentRecord } from '@shared/types/renderdocInvestigation';

export type ReviewSubjectKind = 'reversible_experiment' | 'observed_evidence';

export interface ReviewMaterialKind {
  /** The skeptic-review heading whose checks review this kind of subject. */
  method: string;
  /** The materials a reviewer reads, in skeptic-review's own words. */
  materials: readonly string[];
}

/**
 * A causal conclusion, a counterfactual or an Experiment is reviewed as a reversible experiment: its record and the
 * five signed receipts, whose baseline and variant carry the raw readings. Everything else rests on Evidence records
 * and the raw measurements or images they cite.
 */
export const REVIEW_MATERIALS: Readonly<Record<ReviewSubjectKind, ReviewMaterialKind>> = {
  reversible_experiment: { method: '可逆实验', materials: ['Experiment', '五份签名回执'] },
  observed_evidence: { method: '怎样审', materials: ['Evidence', '原始测量或图像'] },
};

export interface ReviewMaterialGap {
  material: string;
  reason: string;
}

export interface ReviewMaterialReader {
  lookup: InvestigationLookup;
  /** Why the experiment's signed receipts do not verify, or null when all five do. */
  executionEvidenceProblem: (experiment: ExperimentRecord) => string | null;
  /** Whether a cited raw artifact is readable at its recorded hash. */
  artifactReadable: (uri: string, expectedHash: string) => boolean;
}

function experimentGaps(reader: ReviewMaterialReader, experiment: ExperimentRecord | null, id: string | null) {
  if (!experiment)
    return [
      {
        material: 'Experiment',
        reason: id ? `${id} is not a current Experiment` : 'the claim names no Experiment',
      },
    ];
  if (experiment.status !== 'recorded' && experiment.status !== 'rolled_back')
    return [
      {
        material: '五份签名回执',
        reason: `${experiment.experimentId} is ${experiment.status}; receipts exist once it is recorded or rolled back`,
      },
    ];
  const problem = reader.executionEvidenceProblem(experiment);
  return problem ? [{ material: '五份签名回执', reason: problem }] : [];
}

function evidenceGaps(reader: ReviewMaterialReader, evidence: EvidenceRecord[], missingIds: string[]) {
  const gaps: ReviewMaterialGap[] = [];
  if (!evidence.length && !missingIds.length) gaps.push({ material: 'Evidence', reason: 'it cites no Evidence' });
  for (const id of missingIds) gaps.push({ material: 'Evidence', reason: `${id} is not a current Evidence record` });
  for (const item of evidence) {
    if (!item.artifactRefs.length)
      gaps.push({ material: '原始测量或图像', reason: `${item.evidenceId} cites no raw artifact` });
    for (const ref of item.artifactRefs)
      if (!reader.artifactReadable(ref.uri, ref.expectedHash))
        gaps.push({ material: '原始测量或图像', reason: `${ref.uri} is not readable at its recorded hash` });
  }
  return gaps;
}

function claimGaps(reader: ReviewMaterialReader, claim: ClaimRecord): ReviewMaterialGap[] {
  if (claim.projectionKind) return [];
  if (claim.experimentId || isCausalOrCounterfactualClaim(claim))
    return experimentGaps(
      reader,
      claim.experimentId ? reader.lookup.getExperiment(claim.experimentId) : null,
      claim.experimentId,
    );
  const ids = claim.evidenceIds ?? [];
  const found = ids.map((id) => reader.lookup.getEvidence(id));
  return evidenceGaps(
    reader,
    found.filter((item): item is EvidenceRecord => item !== null),
    ids.filter((_, index) => !found[index]),
  );
}

/**
 * The materials a review of this subject would lack. A projected Claim is reviewed through the records it was
 * projected from, which the delegation's evidence closure grants; it carries no materials of its own.
 */
export function reviewMaterialGaps(reader: ReviewMaterialReader, subject: InvestigationSubject): ReviewMaterialGap[] {
  if (subject.kind === 'experiment')
    return experimentGaps(reader, reader.lookup.getExperiment(subject.recordId), subject.recordId);
  if (subject.kind === 'evidence') {
    const evidence = reader.lookup.getEvidence(subject.recordId);
    return evidenceGaps(reader, evidence ? [evidence] : [], evidence ? [] : [subject.recordId]);
  }
  const claim = reader.lookup.getClaim(subject.recordId);
  return claim ? claimGaps(reader, claim) : [{ material: 'Claim', reason: `${subject.recordId} is not current` }];
}
