import { hashesEqual } from '../investigationHash';
import { isRecordUnreadable } from '../reportResolution';
import { resolveSurface } from './resolveSurface';
import { reportClosure, type BindingClosure } from './bindingClosure';
import type { VisualReportRecord, VisualReportView } from '@shared/types/investigationVisualReport';
import type { InvestigationRecord, InvestigationReport } from '@shared/types/renderdocInvestigation';
import type { FigureSources } from '../figures/investigationFigures';
import type { InvestigationLookup } from '../investigationInvariants';
import type { InvestigationIndexEntry } from '../investigationRecordKeys';

/** The store as a reader sees it: the verified lookup and reads by exact version, each with its own repair. */
export interface VisualReportReadContext {
  sessionId: string;
  sources: FigureSources;
  lookup: InvestigationLookup;
  entries: readonly InvestigationIndexEntry[];
  readRecord(artifactId: string, expectedHash?: string): { record: InvestigationRecord; contentHash: string };
}

/** The bound report's closure, or why it cannot be had; one report that stopped reading never fails the view. */
function closureFor(context: VisualReportReadContext, record: VisualReportRecord): BindingClosure | string {
  const { artifactId, expectedHash } = record.report;
  try {
    const report = context.readRecord(artifactId, expectedHash).record as InvestigationReport;
    return reportClosure(context.sessionId, context.sources, context.lookup, report);
  } catch (error) {
    if (isRecordUnreadable(error)) return `report ${artifactId} no longer reads: ${error.message}`;
    throw error;
  }
}

/**
 * A visual report as the reader draws it, recomputed on every read: whether its report version is still current, and
 * each component resolved or left unreadable on its own. Only the tool results behind pointers are cached, by hash.
 */
export function visualReportView(
  context: VisualReportReadContext,
  artifact: { artifactId: string; contentHash: string },
  record: VisualReportRecord,
): VisualReportView {
  const reportEntry = context.entries.find((entry) => entry.artifactId === record.report.artifactId);
  const { view } = resolveSurface('canvas', record.surface, {
    closure: closureFor(context, record),
    report: { artifactId: record.report.artifactId, expectedHash: record.report.expectedHash },
  });
  return {
    artifactId: artifact.artifactId,
    contentHash: artifact.contentHash,
    title: record.title,
    mission: record.mission,
    report: record.report,
    reportCurrent: reportEntry?.status === 'ready' && hashesEqual(reportEntry.contentHash, record.report.expectedHash),
    highlights: record.highlights ?? [],
    surface: view,
  };
}

/** The latest ready visual report that lays out exactly this report version, if one does. */
export function boundVisualReportView(
  context: VisualReportReadContext,
  report: { artifactId: string; contentHash: string },
): VisualReportView | undefined {
  const candidates = context.entries.filter((entry) => entry.kind === 'visual_report' && entry.status === 'ready');
  for (const entry of candidates.reverse()) {
    let read: { record: InvestigationRecord; contentHash: string };
    try {
      read = context.readRecord(entry.artifactId);
    } catch (error) {
      if (isRecordUnreadable(error)) continue;
      throw error;
    }
    const record = read.record as VisualReportRecord;
    if (record.report.artifactId === report.artifactId && hashesEqual(record.report.expectedHash, report.contentHash))
      return visualReportView(context, { artifactId: entry.artifactId, contentHash: read.contentHash }, record);
  }
  return undefined;
}
