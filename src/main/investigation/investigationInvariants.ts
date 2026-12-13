import {
  type ChallengeRecord,
  type ClaimRecord,
  type ClaimSet,
  type CompactProvenanceEntry,
  type EvidenceRecord,
  type ExperimentRecord,
  type InvestigationMission,
  type InvestigationReport,
  type WorldState,
} from '@shared/types/renderdocInvestigation';
import { InvestigationError } from './investigationErrors';
import type { ClaimKind, EpistemicStatus, ExperimentStatus } from '@shared/types/renderdocInvestigation';

const ANALYZER_LAYER_RANK: Record<AnalyzerExplanationLayer, number> = {
  authoring: 0,
  reconstructed: 1,
  observed: 2,
};

export type InvestigationLookup = {
  getWorldState(worldStateId: string): WorldState | null;
  getClaim(claimId: string): ClaimRecord | null;
  getEvidence(evidenceId: string): EvidenceRecord | null;
  getExperiment(experimentId: string): ExperimentRecord | null;
  getChallenge?(challengeId: string): { challengeId: string } | null;
  getArtifact?(artifactId: string): { artifactId: string } | null;
};

/** The WorldStates an experiment names: its baseline, plus the measured variant and restored states once recorded. */
export function experimentWorldStateIds(experiment: ExperimentRecord): string[] {
  return [experiment.baselineWorldStateId, experiment.variantWorldStateId, experiment.restoredWorldStateId].filter(
    (id): id is string => id !== undefined,
  );
}

export function assertSClaim01(
  claim: ClaimRecord,
  lookup: InvestigationLookup,
  options?: { treatAsProjected?: boolean },
): void {
  const projected = options?.treatAsProjected === true || claim.projectionKind != null;
  const provenance = claim.compactProvenance;
  if (projected && (!provenance || provenance.length === 0)) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'projected Claim requires non-empty compactProvenance',
      { invariantId: 'S-CLAIM-01' },
    );
  }
  if (!provenance || provenance.length === 0) return;
  let minRank = Number.POSITIVE_INFINITY;
  for (const entry of provenance) {
    const source = lookup.getClaim(entry.sourceClaimId);
    if (!source) {
      throw new InvestigationError(
        'INVESTIGATION_INVARIANT_VIOLATION',
        `compactProvenance source ${entry.sourceClaimId} is not resolvable`,
        { invariantId: 'S-CLAIM-01', details: { sourceClaimId: entry.sourceClaimId } },
      );
    }
    assertProvenanceMatchesSource(entry, source);
    minRank = Math.min(minRank, epistemicRank(entry.sourceEpistemicStatus));
  }
  if (epistemicRank(claim.epistemic) > minRank) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'projected Claim must not raise epistemic rank above min(source ranks)',
      { invariantId: 'S-CLAIM-01', details: { projected: claim.epistemic, maxLegalRank: minRank } },
    );
  }
}

export function assertProvenanceMatchesSource(entry: CompactProvenanceEntry, source: ClaimRecord): void {
  if (
    entry.sourceClaimId !== source.claimId ||
    entry.sourceEpistemicStatus !== source.epistemic ||
    entry.sourceVerificationLevel !== source.verification
  ) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'compactProvenance fields must match the source ClaimRecord verbatim',
      { invariantId: 'S-CLAIM-01', details: { sourceClaimId: source.claimId } },
    );
  }
}

export function assertSCausal01(claim: ClaimRecord, lookup: InvestigationLookup): void {
  if (!isCausalOrCounterfactualClaim(claim)) return;
  if (!claim.experimentId) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'causal/counterfactual Claim requires experimentId',
      { invariantId: 'S-CAUSAL-01' },
    );
  }
  const experiment = lookup.getExperiment(claim.experimentId);
  if (!experiment) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `experiment ${claim.experimentId} is not resolvable`,
      { invariantId: 'S-CAUSAL-01', details: { experimentId: claim.experimentId } },
    );
  }
  if (experiment.intervention.type === 'none') {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'intervention.type == none cannot support a counterfactual Claim',
      { invariantId: 'S-CAUSAL-01' },
    );
  }
  if (experiment.status !== 'recorded' && experiment.status !== 'rolled_back') {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'causal experiment status must be recorded or rolled_back',
      { invariantId: 'S-CAUSAL-01', details: { status: experiment.status } },
    );
  }
  const rollback = experiment.rollback;
  if (rollback.executed !== true || rollback.baselineRestored !== true || rollback.verifyEvidenceIds.length < 1) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'rollback.executed, baselineRestored, and verifyEvidenceIds are all required',
      { invariantId: 'S-CAUSAL-01' },
    );
  }
  for (const evidenceId of rollback.verifyEvidenceIds) {
    if (!lookup.getEvidence(evidenceId)) {
      throw new InvestigationError(
        'INVESTIGATION_INVARIANT_VIOLATION',
        `verify evidence ${evidenceId} is not resolvable`,
        { invariantId: 'S-CAUSAL-01', details: { evidenceId } },
      );
    }
  }
}

export function assertAnalyzerClaimLayer(claim: ClaimRecord, lookup?: InvestigationLookup): void {
  const layer = analyzerExplanationLayer(claim.claimKind);
  if (!layer) return;
  const crossed =
    layer === 'observed'
      ? claim.epistemic !== 'observed' || claim.verification !== 'observed'
      : layer === 'reconstructed'
        ? claim.epistemic !== 'derived' || claim.verification !== 'reconstructed'
        : claim.epistemic === 'observed' || claim.epistemic === 'derived' || claim.verification === 'observed';
  if (crossed) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `Analyzer claimKind ${claim.claimKind} must stay on the ${layer} layer`,
      {
        invariantId: 'ANALYZER-LAYER',
        details: {
          claimKind: claim.claimKind,
          epistemic: claim.epistemic,
          verification: claim.verification,
          layer,
          projectionKind: claim.projectionKind,
        },
      },
    );
  }
  const provenance = claim.compactProvenance;
  if (!lookup || !provenance || provenance.length === 0) return;
  let minSourceRank = Number.POSITIVE_INFINITY;
  for (const entry of provenance) {
    const source = lookup.getClaim(entry.sourceClaimId);
    if (!source) continue;
    const sourceLayer = analyzerExplanationLayer(source.claimKind);
    if (!sourceLayer) continue;
    minSourceRank = Math.min(minSourceRank, ANALYZER_LAYER_RANK[sourceLayer]);
  }
  if (Number.isFinite(minSourceRank) && ANALYZER_LAYER_RANK[layer] > minSourceRank) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `Analyzer projection must not raise claimKind layer above source (${layer})`,
      {
        invariantId: 'ANALYZER-LAYER',
        details: {
          claimKind: claim.claimKind,
          layer,
          maxLegalRank: minSourceRank,
          projectionKind: claim.projectionKind,
        },
      },
    );
  }
}

export function assertOptimizerExperimentClose(experiment: ExperimentRecord, mission?: InvestigationMission): void {
  if (!isClosedExperimentStatus(experiment.status)) return;
  if (experiment.intervention.type === 'none') {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'intervention.type == none cannot close a recorded or rolled_back experiment',
      { invariantId: 'S-CAUSAL-01', details: { experimentId: experiment.experimentId } },
    );
  }
  const rollback = experiment.rollback;
  if (rollback.executed !== true || rollback.baselineRestored !== true || rollback.verifyEvidenceIds.length < 1) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'recorded or rolled_back experiment cannot close without rollback verify',
      {
        invariantId: 'S-RDC-01',
        details: { experimentId: experiment.experimentId, status: experiment.status, mission },
      },
    );
  }
}

/**
 * An Optimizer experiment compares against a baseline whose benchmark settings were measured. A WorldState that records
 * `not_measured` is fine for any other record; only the baseline an experiment stands on must carry measured settings.
 */
export function assertMeasuredBaseline(experiment: ExperimentRecord, lookup: InvestigationLookup): void {
  const baseline = lookup.getWorldState(experiment.baselineWorldStateId);
  if (!baseline || !('status' in baseline.benchmark)) return;
  throw new InvestigationError(
    'INVESTIGATION_INVARIANT_VIOLATION',
    `Optimizer experiment ${experiment.experimentId} needs a baseline WorldState with measured benchmark settings, but ${baseline.worldStateId} records its benchmark as not_measured (${baseline.benchmark.reason}). Measure the benchmark, write the WorldState again with the same worldStateId (it becomes a new version), then write the experiment.`,
    {
      invariantId: 'S-STATE-01',
      details: { experimentId: experiment.experimentId, worldStateId: baseline.worldStateId },
    },
  );
}

export function assertReportContractPresent(
  report: InvestigationReport,
  lookup: InvestigationLookup,
  options?: { mission?: InvestigationMission },
): void {
  const contract = report.reportContract;
  if (!contract) {
    throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', 'ready report requires reportContract', {
      invariantId: 'S-CLAIM-01',
    });
  }
  const missing = [
    contract.conclusion,
    contract.evidence,
    contract.verification,
    contract.limitations,
    contract.status,
    contract.links,
    contract.candidateStatus,
  ].some((value) => typeof value !== 'string' || value.trim().length < 1);
  if (missing || !Array.isArray(contract.artifactIds) || contract.artifactIds.length < 1) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'reportContract requires conclusion, evidence, verification, limitations, status, links, artifactIds, and candidateStatus',
      { invariantId: 'S-CLAIM-01' },
    );
  }
  if (report.claimIds.length < 1) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'ready report requires at least one resolvable claimId in report.claimIds (Standalone Claim or current ClaimSet item).',
      { invariantId: 'S-CLAIM-01' },
    );
  }
  for (const artifactId of contract.artifactIds) {
    if (typeof artifactId !== 'string' || artifactId.trim().length < 1 || !lookup.getArtifact?.(artifactId)) {
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `reportContract artifact ${artifactId} is not resolvable`,
        { invariantId: 'S-CLAIM-01', details: { artifactId } },
      );
    }
  }
  const mission = options?.mission ?? report.mission;
  for (const claimId of report.claimIds) {
    const claim = lookup.getClaim(claimId);
    if (!claim) {
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `report claim ${claimId} is not resolvable; claimIds must reference an existing ClaimRecord or ClaimSet item.`,
      );
    }
    assertSClaim01(claim, lookup);
    if (mission === 'analyzer') assertAnalyzerClaimLayer(claim, lookup);
    assertReportWorldStateIsolated(claim.worldStateId, claim.experimentId ?? null, report, lookup);
    for (const evidenceId of claim.evidenceIds ?? []) {
      const evidence = lookup.getEvidence(evidenceId);
      if (!evidence) continue;
      if (evidence.stale) {
        throw new InvestigationError(
          'INVESTIGATION_INVARIANT_VIOLATION',
          `report cannot cite stale evidence ${evidenceId}`,
          { invariantId: 'S-RDC-01', details: { evidenceId } },
        );
      }
      assertReportWorldStateIsolated(evidence.worldStateId, evidence.experimentId ?? null, report, lookup);
    }
  }
  for (const evidenceId of report.evidenceIds) {
    const evidence = lookup.getEvidence(evidenceId);
    if (!evidence) {
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `report evidence ${evidenceId} is not resolvable; evidenceIds use EvidenceRecord.evidenceId (or an EvidencePack item), not artifactId. Read the evidence artifact to inspect its record key.`,
      );
    }
    if (evidence.stale) {
      throw new InvestigationError(
        'INVESTIGATION_INVARIANT_VIOLATION',
        `report cannot cite stale evidence ${evidenceId}`,
        { invariantId: 'S-RDC-01', details: { evidenceId } },
      );
    }
    assertReportWorldStateIsolated(evidence.worldStateId, evidence.experimentId ?? null, report, lookup);
  }
}

function assertReportWorldStateIsolated(
  worldStateId: string,
  experimentId: string | null,
  report: InvestigationReport,
  lookup: InvestigationLookup,
): void {
  const worldState = lookup.getWorldState(worldStateId);
  if (!worldState) return;
  if (worldState.validity === 'polluted' || worldState.validity === 'stale') {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `report cannot depend on ${worldState.validity} worldState ${worldStateId}`,
      { invariantId: 'S-RDC-01', details: { worldStateId, validity: worldState.validity } },
    );
  }
  if (!isWorldStateMutated(worldState)) return;
  const candidateIds = [experimentId, ...report.experimentIds].filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  const isolated = candidateIds.some((id) => {
    const exp = lookup.getExperiment(id);
    if (!exp) return false;
    return (
      experimentWorldStateIds(exp).includes(worldStateId) &&
      !evaluateSRdc01({ worldState, experiment: exp, lookup }).polluted
    );
  });
  if (!isolated) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `mutated worldState ${worldStateId} requires a closed isolated experiment with verified rollback before completion`,
      { invariantId: 'S-RDC-01', details: { worldStateId } },
    );
  }
}

export function assertClaimRecordRefs(
  claim: ClaimRecord,
  lookup: InvestigationLookup,
  options?: { treatAsProjected?: boolean; mission?: InvestigationMission },
): void {
  if (!lookup.getWorldState(claim.worldStateId)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `worldState ${claim.worldStateId}`);
  }
  for (const otherId of [...(claim.supports ?? []), ...(claim.contradicts ?? [])]) {
    if (otherId === claim.claimId || !lookup.getClaim(otherId)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `claim ref ${otherId}`);
    }
  }
  if (claim.experimentId && !lookup.getExperiment(claim.experimentId)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `experiment ${claim.experimentId}`);
  }
  assertSClaim01(claim, lookup, options);
  if (isCausalOrCounterfactualClaim(claim)) assertSCausal01(claim, lookup);
  if (options?.mission === 'analyzer') assertAnalyzerClaimLayer(claim, lookup);
}

/**
 * S-EVIDENCE-01: an observation is only as good as what was observed. A non-projected observed claim cites at least
 * one resolvable Evidence; a projected claim (a report conclusion) inherits through its provenance, so each observed
 * source it cites must do the same.
 */
export function assertObservedClaimEvidence(
  claim: ClaimRecord,
  lookup: InvestigationLookup,
  options?: { treatAsProjected?: boolean },
): void {
  const projected = options?.treatAsProjected === true || claim.projectionKind != null;
  const cited = projected
    ? (claim.compactProvenance ?? []).flatMap((entry) => {
        const source = lookup.getClaim(entry.sourceClaimId);
        return source && source.projectionKind == null && source.epistemic === 'observed' ? [source] : [];
      })
    : claim.epistemic === 'observed'
      ? [claim]
      : [];
  for (const observed of cited) {
    if (!verifyEvidenceIdsResolvable(observed.evidenceIds ?? [], lookup)) {
      throw new InvestigationError(
        'INVESTIGATION_INVARIANT_VIOLATION',
        `observed claim ${observed.claimId} must cite at least one resolvable evidenceId (EvidenceRecord.evidenceId or an EvidencePack item, not an artifactId)`,
        {
          invariantId: 'S-EVIDENCE-01',
          details: { claimId: observed.claimId, evidenceIds: observed.evidenceIds ?? [] },
        },
      );
    }
  }
}

export function assertReportRecordRefs(
  report: InvestigationReport,
  lookup: InvestigationLookup,
  options?: { mission?: InvestigationMission },
): void {
  const mission = options?.mission ?? report.mission;
  for (const evidenceId of report.evidenceIds) {
    if (!lookup.getEvidence(evidenceId)) {
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `report evidence ${evidenceId} is not resolvable; evidenceIds use EvidenceRecord.evidenceId (or an EvidencePack item), not artifactId. Read the evidence artifact to inspect its record key.`,
      );
    }
  }
  for (const experimentId of report.experimentIds) {
    const experiment = lookup.getExperiment(experimentId);
    if (!experiment) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `report experiment ${experimentId}`);
    }
    // The mission decides whose closing rules apply, not optional fields a debugger experiment may also carry.
    if (mission === 'optimizer') {
      if (!isClosedExperimentStatus(experiment.status)) {
        throw new InvestigationError(
          'INVESTIGATION_INVARIANT_VIOLATION',
          `Optimizer report cannot cite experiment ${experimentId} that is not recorded or rolled_back`,
          { invariantId: 'S-RDC-01', details: { experimentId, status: experiment.status } },
        );
      }
      assertOptimizerExperimentClose(experiment, mission);
    }
  }
  for (const claimId of report.claimIds) {
    const claim = lookup.getClaim(claimId);
    if (!claim) {
      throw new InvestigationError(
        'INVESTIGATION_REF_UNRESOLVED',
        `report claim ${claimId} is not resolvable; claimIds must reference an existing ClaimRecord or ClaimSet item.`,
      );
    }
    assertClaimRecordRefs(claim, lookup, { mission });
  }
}

export function assertChallengeRecordRefs(challenge: ChallengeRecord, lookup: InvestigationLookup): void {
  const { type, id } = challenge.targetRef;
  const resolved =
    type === 'claim' ? lookup.getClaim(id) : type === 'evidence' ? lookup.getEvidence(id) : lookup.getExperiment(id);
  if (!resolved) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `challenge target ${type}:${id}`);
  }
  if (challenge.status === 'resolved' && challenge.resolutionClaimId && !lookup.getClaim(challenge.resolutionClaimId)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `resolution claim ${challenge.resolutionClaimId}`);
  }
}

export function assertCheckpointRecordRefs(
  checkpoint: {
    currentWorldStateId: string;
    completedExperiments: string[];
    criticalArtifactRefs: string[];
    established: string[];
    rejected: string[];
  },
  lookup: InvestigationLookup,
): void {
  if (!lookup.getWorldState(checkpoint.currentWorldStateId)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `worldState ${checkpoint.currentWorldStateId}`);
  }
  for (const experimentId of checkpoint.completedExperiments) {
    if (!lookup.getExperiment(experimentId)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `experiment ${experimentId}`);
    }
  }
  for (const artifactId of checkpoint.criticalArtifactRefs) {
    if (!lookup.getArtifact?.(artifactId)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `artifact ${artifactId}`);
    }
  }
  for (const claimId of [...checkpoint.established, ...checkpoint.rejected]) {
    if (!lookup.getClaim(claimId)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `claim ${claimId}`);
    }
  }
}

export function assertSState01(evidence: EvidenceRecord, lookup: InvestigationLookup): void {
  if (!lookup.getWorldState(evidence.worldStateId)) {
    throw new InvestigationError(
      'INVESTIGATION_REF_UNRESOLVED',
      `Evidence.worldStateId ${evidence.worldStateId} is not resolvable`,
      { invariantId: 'S-STATE-01', details: { worldStateId: evidence.worldStateId } },
    );
  }
}

export function assertObservedToolEvidenceHasArtifact(evidence: EvidenceRecord): void {
  if (
    evidence.source.kind === 'tool' &&
    evidence.epistemicStatus === 'observed' &&
    evidence.strength === 'strong' &&
    !evidence.stale &&
    evidence.artifactRefs.length === 0
  ) {
    throw new InvestigationError(
      'INVESTIGATION_REF_UNRESOLVED',
      'strong observed tool evidence requires a resolvable artifactRef and content hash',
      { invariantId: 'S-CTX-01' },
    );
  }
}

export function assertEvidenceLinks(evidence: EvidenceRecord, lookup: InvestigationLookup): void {
  for (const claimId of evidence.claimIds) {
    if (!lookup.getClaim(claimId)) {
      throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `evidence claim ${claimId}`, {
        invariantId: 'S-CTX-01',
      });
    }
  }
  if (evidence.experimentId && !lookup.getExperiment(evidence.experimentId)) {
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `experiment ${evidence.experimentId}`, {
      invariantId: 'S-CTX-01',
    });
  }
}

export function verifyEvidenceIdsResolvable(evidenceIds: string[], lookup: InvestigationLookup): boolean {
  return evidenceIds.length >= 1 && evidenceIds.every((evidenceId) => Boolean(lookup.getEvidence(evidenceId)));
}

export function experimentSatisfiesRdcIsolation(
  experiment: ExperimentRecord | null,
  lookup: InvestigationLookup,
): boolean {
  // Only a closed experiment passed the signed-receipt check, whose five stages share one owning lease, process and
  // interaction lock: that, not a flag the agent writes, is the proof the replay was held exclusively.
  if (!experiment || (experiment.status !== 'recorded' && experiment.status !== 'rolled_back')) return false;
  if (experiment.intervention.type === 'none') return false;
  const rollback = experiment.rollback;
  return (
    rollback.executed === true &&
    rollback.baselineRestored === true &&
    verifyEvidenceIdsResolvable(rollback.verifyEvidenceIds, lookup)
  );
}

export function evaluateSRdc01(input: {
  worldState: WorldState;
  experiment: ExperimentRecord | null;
  lookup: InvestigationLookup;
}): { polluted: boolean; staleEvidence: boolean } {
  if (!isWorldStateMutated(input.worldState)) {
    return { polluted: false, staleEvidence: false };
  }
  const isolated = experimentSatisfiesRdcIsolation(input.experiment, input.lookup);
  if (isolated) return { polluted: false, staleEvidence: false };
  return { polluted: true, staleEvidence: true };
}

export function collectProjectedClaims(record: unknown): ClaimRecord[] {
  if (!record || typeof record !== 'object') return [];
  const value = record as Record<string, unknown>;
  if (Array.isArray(value.items)) {
    return value.items.filter((item): item is ClaimRecord => isClaimRecord(item));
  }
  return isClaimRecord(record) ? [record] : [];
}

function isClaimRecord(value: unknown): value is ClaimRecord {
  return Boolean(
    value && typeof value === 'object' && 'claimId' in value && 'claimKind' in value && 'epistemic' in value,
  );
}

/**
 * Applies S-EVIDENCE-01 when a record is written as ready: a ready claim, every item of a ready ClaimSet, and every
 * conclusion of a ready report. Drafts may still be gathering evidence, and records read back are not re-judged, so
 * investigations recorded before the rule keep reading.
 */
export function assertReadyObservedEvidence(kind: string, record: unknown, lookup: InvestigationLookup): void {
  if (kind === 'claim') assertObservedClaimEvidence(record as ClaimRecord, lookup);
  if (kind === 'claim_set') for (const claim of (record as ClaimSet).items) assertObservedClaimEvidence(claim, lookup);
  if (kind === 'report') {
    for (const claimId of (record as InvestigationReport).claimIds) {
      const claim = lookup.getClaim(claimId);
      if (claim) assertObservedClaimEvidence(claim, lookup);
    }
  }
}

/** Epistemic partial order: unknown < inferred < derived < observed. */
export const EPISTEMIC_RANK: Record<EpistemicStatus, number> = {
  unknown: 0,
  inferred: 1,
  derived: 2,
  observed: 3,
};

export function epistemicRank(status: EpistemicStatus): number {
  return EPISTEMIC_RANK[status];
}

export function isCausalOrCounterfactualClaim(
  claim: Pick<ClaimRecord, 'claimKind' | 'declaresCounterfactual'>,
): boolean {
  return claim.claimKind === 'causal_conclusion' || claim.declaresCounterfactual === true;
}

export const ANALYZER_EXPLANATION_LAYERS = ['observed', 'reconstructed', 'authoring'] as const;

export type AnalyzerExplanationLayer = (typeof ANALYZER_EXPLANATION_LAYERS)[number];

/** Observed / Reconstructed / Authoring. Non-architecture kinds return null. */
export function analyzerExplanationLayer(claimKind: ClaimKind): AnalyzerExplanationLayer | null {
  if (claimKind === 'observed_fact') return 'observed';
  if (claimKind === 'derived_structure') return 'reconstructed';
  if (claimKind === 'semantic_inference' || claimKind === 'hypothesis') return 'authoring';
  return null;
}

export function isClosedExperimentStatus(status: ExperimentStatus): boolean {
  return status === 'recorded' || status === 'rolled_back';
}

export function isWorldStateMutated(state: Pick<WorldState, 'shaderReplacement' | 'patchStack'>): boolean {
  return state.shaderReplacement != null || state.patchStack.length > 0;
}
