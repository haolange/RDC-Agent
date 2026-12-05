import type { InvestigationArtifactKind } from '@shared/types/renderdocInvestigation';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';

/** How a kind refers to other records, returned with its schema so the first write gets the references right. */
export const RECORD_ID_POLICIES: Partial<Record<InvestigationArtifactKind, string>> = {
  claim_set:
    'ClaimSet.items define ClaimRecords, not references to previously written claims. New claimIds must be unique; when versioning through supersedes, retain the IDs of continuing claims.',
  report:
    'A report cites existing ClaimRecord IDs in claimIds (including members of a current ClaimSet). Read the source Claim or ClaimSet first and reference each claimId directly.',
  evidence: 'Write each artifactRefs URI and its verified expectedHash once from the source artifact read.',
  evidence_pack: 'Write each artifactRefs URI and its verified expectedHash once from the source artifact read.',
  visual_report:
    "A visual report binds values and never states one. Write it status=ready, with sourceRefs and record.report naming the current ready report version of the same mission. A number is {from:'measurement',experimentId,phase,stat} of a closed experiment in that report, or {from:'evidence',evidenceId,artifact,pointer} into a tool result one of the report's Evidence records cites (an RDC result's text is {result,…}, so pointers start /result/). An image is a uri and expectedHash the report's evidence or experiments cite. A rejected write lists every failing binding by path; an accepted one lists what each resolved to.",
};

/** A small record body to adapt; the placeholders name where each value comes from. */
export const VISUAL_REPORT_EXAMPLE: VisualReportRecord = {
  title: 'Two shadow cascades instead of four',
  mission: 'optimizer',
  report: { artifactId: '<report artifactId>', expectedHash: 'sha256:<report contentHash>' },
  lead: [
    {
      type: 'metric',
      label: 'Median frame time',
      value: { from: 'measurement', experimentId: '<experimentId>', phase: 'variant', stat: 'median' },
      compareTo: { from: 'measurement', experimentId: '<experimentId>', phase: 'baseline', stat: 'median' },
      format: 'milliseconds',
    },
  ],
  sections: [
    {
      heading: 'What changed on screen',
      blocks: [
        {
          type: 'imageCompare',
          title: 'Shadow map',
          before: { uri: '<image uri>', expectedHash: 'sha256:<image hash>' },
          after: { uri: '<image uri>', expectedHash: 'sha256:<image hash>' },
        },
        {
          type: 'table',
          title: 'Slowest draws',
          source: {
            evidenceId: '<evidenceId>',
            artifact: '<one of its artifactRefs URIs>',
            pointer: '/result/events',
            columns: [
              { key: 'eventId', label: 'Event' },
              { key: 'duration', label: 'GPU time', format: 'microseconds' },
            ],
          },
        },
      ],
    },
  ],
};
