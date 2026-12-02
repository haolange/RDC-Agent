import { hashesEqual } from './investigationHash';
import type {
  ClaimRecord,
  ClaimSet,
  EvidencePack,
  ExperimentRecord,
  InvestigationMission,
  MissionCheckpoint,
} from '@shared/types/renderdocInvestigation';
import type { TurnCompletionInput } from '../agent-runtime/agent/TurnCompletionValidator';
import type { InvestigationArtifactService } from './InvestigationArtifactService';
import type { InvestigationReadResult } from './investigationArtifactWrite';

function hasFindings({ manifest, record }: InvestigationReadResult): boolean {
  const grounded = (claim: ClaimRecord) => claim.epistemic === 'observed' || claim.epistemic === 'derived';
  switch (manifest.kind) {
    case 'evidence':
      return true;
    case 'evidence_pack':
      return (record as EvidencePack).items.length > 0;
    case 'claim':
      return grounded(record as ClaimRecord);
    case 'claim_set':
      return (record as ClaimSet).items.some(grounded);
    case 'experiment':
      return Boolean((record as ExperimentRecord).result);
    case 'checkpoint': {
      const checkpoint = record as MissionCheckpoint;
      return Boolean(
        checkpoint.established.length || checkpoint.rejected.length || checkpoint.completedExperiments.length,
      );
    }
    default:
      return false;
  }
}

/** An empty draft list requires a report; no results means the Agent can explain an early stop directly. */
export function findPartialInvestigationResults(
  service: InvestigationArtifactService,
  sessionId: string,
  mission: InvestigationMission,
  input: Pick<TurnCompletionInput, 'evidenceRefs' | 'investigationStartedAt'>,
): InvestigationReadResult[] | null {
  const entries = service.list(sessionId);
  const drafts: InvestigationReadResult[] = [];
  let found = false;
  for (const entry of entries) {
    if (entry.status !== 'draft' && entry.status !== 'ready') continue;
    const inCycle =
      input.investigationStartedAt !== undefined && Date.parse(entry.createdAt) >= input.investigationStartedAt;
    const cited = input.evidenceRefs?.some(
      (ref) => ref.uri === entry.contentUri && hashesEqual(ref.hash, entry.contentHash),
    );
    if (!inCycle && !cited) continue;
    const result = service.readRecord(sessionId, entry.artifactId);
    if (result.manifest.mission !== mission) continue;
    if (
      result.manifest.kind === 'report' &&
      (result.manifest.status === 'draft' || result.manifest.status === 'ready') &&
      (inCycle || input.investigationStartedAt === undefined)
    )
      drafts.push(result);
    else found ||= hasFindings(result);
  }
  const needsReport =
    found ||
    drafts.length > 0 ||
    service.hasSignedMeasurement(sessionId, input.investigationStartedAt, input.evidenceRefs ?? []);
  return needsReport ? drafts : null;
}
