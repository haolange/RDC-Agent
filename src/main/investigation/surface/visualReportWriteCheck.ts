import { InvestigationError } from '../investigationErrors';
import { hashesEqual } from '../investigationHash';
import { resolveSurface } from './resolveSurface';
import { reportClosure } from './bindingClosure';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { SurfaceEchoLine } from '@shared/types/surfaceSpec';
import type { ArtifactSourceRef, InvestigationReport } from '@shared/types/renderdocInvestigation';
import type { FigureSources } from '../figures/investigationFigures';
import type { InvestigationLookup } from '../investigationInvariants';
import type { InvestigationIndexEntry } from '../investigationRecordKeys';

/** The store as a write sees it: inside the session lock, through the raw lookup, without read repair. */
export interface VisualReportWriteContext {
  sessionId: string;
  sources: FigureSources;
  lookup: InvestigationLookup;
  findEntry(artifactId: string): InvestigationIndexEntry | undefined;
  readReport(entry: InvestigationIndexEntry): InvestigationReport;
}

const FAILURES_SHOWN = 12;

/**
 * A visual report lays out the current ready version of one report of its mission, names it in sourceRefs, and every
 * binding resolves inside that report's closure. There is no draft stage: the record holds only layout and bindings,
 * which either resolve now or do not. Returns what each binding resolved to, for the model to check.
 */
export function assertVisualReportWrite(
  context: VisualReportWriteContext,
  input: { record: VisualReportRecord; status: 'draft' | 'ready'; sourceRefs: readonly ArtifactSourceRef[] },
): SurfaceEchoLine[] {
  const { record } = input;
  const { artifactId, expectedHash } = record.report;
  if (input.status !== 'ready')
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      'a visual report is written ready: it lays out a ready report version and has no draft stage',
    );
  const entry = context.findEntry(artifactId);
  if (!entry || entry.kind !== 'report')
    throw new InvestigationError('INVESTIGATION_REF_UNRESOLVED', `report ${artifactId} does not exist`);
  if (entry.status !== 'ready')
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `report ${artifactId} is ${entry.status}; a visual report lays out the current ready version`,
    );
  if (!hashesEqual(entry.contentHash, expectedHash))
    throw new InvestigationError(
      'INVESTIGATION_HASH_MISMATCH',
      `report ${artifactId} has ${entry.contentHash}, not ${expectedHash}`,
    );
  if (!input.sourceRefs.some((source) => source.artifactId === artifactId))
    throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', `sourceRefs must name report ${artifactId}`);
  const report = context.readReport(entry);
  if (report.mission !== record.mission)
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `report ${artifactId} belongs to ${report.mission}, not ${record.mission}`,
    );
  const closure = reportClosure(context.sessionId, context.sources, context.lookup, report);
  const { failures, echo } = resolveSurface('canvas', record.surface, {
    closure,
    report: { artifactId, expectedHash: entry.contentHash },
  });
  if (failures.length) {
    const more = failures.length > FAILURES_SHOWN ? [`… and ${failures.length - FAILURES_SHOWN} more`] : [];
    throw new InvestigationError(
      'INVESTIGATION_REF_UNRESOLVED',
      ['bindings that do not resolve:', ...failures.slice(0, FAILURES_SHOWN), ...more].join('\n'),
    );
  }
  return echo;
}
