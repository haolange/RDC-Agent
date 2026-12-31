import type { InvestigationArtifactKind } from '@shared/types/renderdocInvestigation';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';

/** How a kind refers to other records, returned with its schema so the first write gets the references right. */
export const RECORD_ID_POLICIES: Partial<Record<InvestigationArtifactKind, string>> = {
  claim_set:
    'ClaimSet.items define ClaimRecords, not references to previously written claims. New claimIds must be unique; when versioning through supersedes, retain the IDs of continuing claims.',
  report:
    'A report cites existing ClaimRecord IDs in claimIds (including members of a current ClaimSet). Read the source Claim or ClaimSet first and reference each claimId directly.',
  evidence: 'Write each artifactRefs URI and its verified expectedHash once from the source artifact read.',
  world_state:
    'kind and validity follow the signed receipts on your replay: write unknown and the host fills baseline, restored_baseline or experiment, with valid; a kind the receipts contradict is refused with the host state. Fields you could not read stay unknown or not_measured.',
  evidence_pack: 'Write each artifactRefs URI and its verified expectedHash once from the source artifact read.',
  knowledge_proposal:
    'Each item cites in sourceRefs the session:// URI and expectedHash of every record or tool result it rests on, as this session read it, and names existing cards in relatedCards with the contentHash knowledge_search or knowledge_read returned. Write it status=ready, with sourceRefs naming the investigation records it distils.',
  visual_report:
    "A visual report is a Canvas surface: a flat list of components with ids, one root, layout components naming their children (load the surface-composition skill for the catalog). It binds values and never states one. Write it status=ready, with sourceRefs and record.report naming the current ready report version of the same mission. A number is {from:'measurement',experimentId,phase,stat} of a closed experiment in that report, or {from:'evidence',evidenceId,artifact,pointer} into a tool result one of the report's Evidence records cites (a GPU result's text is {result,…}, so pointers start /result/); prose names numbers as {name} placeholders filled from text.values. An image is a uri and expectedHash the report's evidence or experiments cite. highlights names up to three stat, imageCompare or chart components for the chat card. A rejected write lists every failing component by path; an accepted one lists what each binding resolved to.",
};

/** A small record body to adapt; the placeholders name where each value comes from. */
export const VISUAL_REPORT_EXAMPLE: VisualReportRecord = {
  title: 'Two shadow cascades instead of four',
  mission: 'optimizer',
  report: { artifactId: '<report artifactId>', expectedHash: 'sha256:<report contentHash>' },
  highlights: ['frame-time'],
  surface: {
    root: 'page',
    components: [
      { id: 'page', type: 'stack', children: ['frame-time', 'summary', 'screen'] },
      {
        id: 'frame-time',
        type: 'stat',
        label: 'Median frame time',
        value: { from: 'measurement', experimentId: '<experimentId>', phase: 'variant', stat: 'median' },
        compareTo: { from: 'measurement', experimentId: '<experimentId>', phase: 'baseline', stat: 'median' },
        format: 'milliseconds',
      },
      {
        id: 'summary',
        type: 'text',
        markdown: 'Dropping two cascades saves {saved} per frame in replay.',
        values: {
          saved: {
            value: {
              op: 'delta',
              a: { from: 'measurement', experimentId: '<experimentId>', phase: 'variant', stat: 'median' },
              b: { from: 'measurement', experimentId: '<experimentId>', phase: 'baseline', stat: 'median' },
            },
            format: 'milliseconds',
          },
        },
      },
      { id: 'screen', type: 'card', title: 'What changed on screen', children: ['shadow', 'draws'] },
      {
        id: 'shadow',
        type: 'imageCompare',
        title: 'Shadow map',
        before: { uri: '<image uri>', expectedHash: 'sha256:<image hash>' },
        after: { uri: '<image uri>', expectedHash: 'sha256:<image hash>' },
      },
      {
        id: 'draws',
        type: 'table',
        title: 'Where the GPU time goes',
        source: {
          evidenceId: '<evidenceId>',
          artifact: '<one of its artifactRefs URIs>',
          pointer: '/result/data/rows',
          columns: [
            { key: 'group', label: 'Pass' },
            { key: 'duration_s', label: 'GPU time', format: 'seconds' },
          ],
        },
      },
    ],
  },
};
