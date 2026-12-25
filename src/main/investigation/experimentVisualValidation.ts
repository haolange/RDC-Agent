import { isToolImageUri } from '@shared/types/sessionArtifact';
import { sessionReceiptImages } from '../sessions/artifacts/ToolReceiptImages';
import { InvestigationError } from './investigationErrors';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';

/**
 * A newly written experiment's before, after and diff must each be a tool image of this session that a tool-result
 * receipt lists, so the figure a reader shows is the captured pixels and not a description. Only writes call this;
 * a read trusts the record the write accepted.
 */
export function assertVisualValidationReceipted(
  resolver: SessionArtifactResolver,
  sessionId: string,
  experiment: ExperimentRecord,
): void {
  const visual = experiment.visualValidation;
  if (!visual) return;
  let listed: ReadonlyMap<string, string> | undefined;
  for (const field of ['before', 'after', 'diff'] as const) {
    const uri = visual[field];
    if (uri === undefined) continue;
    listed ??= sessionReceiptImages(resolver, sessionId);
    if (isToolImageUri(uri) && listed.has(uri)) continue;
    throw new InvestigationError(
      'INVESTIGATION_REF_UNRESOLVED',
      `visualValidation.${field} must be an image reference (session://tool-outputs/…image-<sha256>.<ext>) that a tool result of this session lists; got ${JSON.stringify(uri)}. Cite the image a read or capture returned, not a description.`,
      { invariantId: 'S-CTX-01', details: { experimentId: experiment.experimentId, field } },
    );
  }
}
