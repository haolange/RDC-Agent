import { type InvestigationArtifactKind } from '@shared/types/renderdocInvestigation';
import { InvestigationError } from './investigationErrors';
import type { InvestigationRecordType } from '@shared/types/renderdocInvestigation';

export const INVESTIGATION_NAMESPACE = 'rdc.investigation' as const;

export interface InvestigationKindRegistryEntry {
  kind: InvestigationArtifactKind;
  recordType: InvestigationRecordType;
  schema: `${typeof INVESTIGATION_NAMESPACE}.${InvestigationRecordType}`;
  /**
   * Whether the kind's body is a node of the record graph: it owns or cites logical IDs that other records, the
   * completion gate and read repair walk. A kind outside the graph (the visual report, a knowledge proposal) is read
   * alone: only a read of that one record parses its body, so a body that no longer matches its schema fails that read alone.
   */
  graph: boolean;
}

export const INVESTIGATION_KIND_REGISTRY: readonly InvestigationKindRegistryEntry[] = [
  { kind: 'world_state', recordType: 'WorldState', schema: 'rdc.investigation.WorldState', graph: true },
  { kind: 'evidence', recordType: 'EvidenceRecord', schema: 'rdc.investigation.EvidenceRecord', graph: true },
  { kind: 'evidence_pack', recordType: 'EvidencePack', schema: 'rdc.investigation.EvidencePack', graph: true },
  { kind: 'claim', recordType: 'ClaimRecord', schema: 'rdc.investigation.ClaimRecord', graph: true },
  { kind: 'claim_set', recordType: 'ClaimSet', schema: 'rdc.investigation.ClaimSet', graph: true },
  { kind: 'experiment', recordType: 'ExperimentRecord', schema: 'rdc.investigation.ExperimentRecord', graph: true },
  { kind: 'challenge', recordType: 'ChallengeRecord', schema: 'rdc.investigation.ChallengeRecord', graph: true },
  { kind: 'checkpoint', recordType: 'MissionCheckpoint', schema: 'rdc.investigation.MissionCheckpoint', graph: true },
  { kind: 'report', recordType: 'InvestigationReport', schema: 'rdc.investigation.InvestigationReport', graph: true },
  { kind: 'visual_report', recordType: 'VisualReport', schema: 'rdc.investigation.VisualReport', graph: false },
  {
    kind: 'knowledge_proposal',
    recordType: 'KnowledgeProposal',
    schema: 'rdc.investigation.KnowledgeProposal',
    graph: false,
  },
] as const;

const KIND_BY_ID = new Map<string, InvestigationKindRegistryEntry>(
  INVESTIGATION_KIND_REGISTRY.map((entry) => [entry.kind, entry]),
);

export function requireInvestigationKind(kind: string): InvestigationKindRegistryEntry {
  const resolved = resolveInvestigationKind(kind);
  if (!resolved) {
    throw new InvestigationError('INVESTIGATION_KIND_UNKNOWN', `unregistered kind "${kind}"`);
  }
  return resolved;
}

export function isInvestigationArtifactKind(value: string): value is InvestigationArtifactKind {
  return resolveInvestigationKind(value) != null;
}

export function isGraphKind(kind: InvestigationArtifactKind): boolean {
  return requireInvestigationKind(kind).graph;
}

export function resolveInvestigationKind(kind: string): InvestigationKindRegistryEntry | null {
  return KIND_BY_ID.get(kind) ?? null;
}
