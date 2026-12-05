import { hashesEqual } from './investigationHash';
import { readableRecord } from './reportResolution';
import type { InvestigationDeliverable } from '@shared/types/renderdocInvestigation';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { InvestigationArtifactService } from './InvestigationArtifactService';
import type { InvestigationReadResult } from './investigationArtifactWrite';

type DeliverableGap = (
  service: InvestigationArtifactService,
  sessionId: string,
  report: InvestigationReadResult,
) => string | null;

/** A ready visual report lays out exactly the report version this turn delivers. */
const visualReportGap: DeliverableGap = (service, sessionId, report) => {
  const bound = service
    .list(sessionId, { kind: 'visual_report', status: 'ready' })
    .flatMap((entry) => readableRecord(() => service.readRecord(sessionId, entry.artifactId)))
    .some((read) => {
      const binding = (read.record as VisualReportRecord).report;
      return binding.artifactId === report.manifest.artifactId && hashesEqual(binding.expectedHash, report.contentHash);
    });
  return bound
    ? null
    : `visual_report: write a ready visual_report whose report is { artifactId: ${report.manifest.artifactId}, expectedHash: ${report.contentHash} }`;
};

const DELIVERABLE_GAPS: Record<InvestigationDeliverable, DeliverableGap> = { visual_report: visualReportGap };

/** What each deliverable the approved plan lists still lacks for the delivered report; empty when all are there. */
export function missingDeliverables(
  deliverables: readonly InvestigationDeliverable[],
  service: InvestigationArtifactService,
  sessionId: string,
  report: InvestigationReadResult,
): string[] {
  return deliverables.flatMap((deliverable) => DELIVERABLE_GAPS[deliverable](service, sessionId, report) ?? []);
}
