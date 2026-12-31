import { gpuExecutionReceipts, type GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { sessionArtifactResolver, type SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { investigationArtifactService, type InvestigationArtifactService } from './InvestigationArtifactService';
import { figuresForRecord } from './figures/investigationFigures';
import { resolveReport } from './reportResolution';
import { boundVisualReportView, visualReportView, type VisualReportReadContext } from './surface/visualReportRead';
import type { VisualReportRecord, VisualReportView } from '@shared/types/investigationVisualReport';
import type {
  InvestigationReadIpcResult,
  InvestigationReport,
  InvestigationRecord,
  InvestigationArtifactManifest,
} from '@shared/types/renderdocInvestigation';
import type { FigureSources } from './figures/investigationFigures';
import type { InvestigationSnapshot } from './InvestigationSnapshot';

export interface RendererReadDeps {
  service: InvestigationArtifactService;
  resolver: SessionArtifactResolver;
  receipts: GpuExecutionReceipts;
}

const DEFAULT_DEPS: RendererReadDeps = {
  service: investigationArtifactService,
  resolver: sessionArtifactResolver,
  receipts: gpuExecutionReceipts,
};

/**
 * One record as the reader shows it: the verified bytes, a report's resolved closure, and the figures main derives
 * from the record and its receipts. Store and integrity failures throw for the caller's error mapping; a related
 * record or receipt that no longer verifies is counted or marked inside the result instead.
 */
export async function readInvestigationForRenderer(
  sessionId: string,
  artifactId: string,
  expectedHash: string,
  deps: RendererReadDeps = DEFAULT_DEPS,
): Promise<InvestigationReadIpcResult> {
  const snapshot = await deps.service.snapshot(sessionId);
  const result = snapshot.record(artifactId, expectedHash);
  const resolvedReport =
    result.manifest.kind === 'report'
      ? resolveReport(snapshot.lookup(), result.record as InvestigationReport)
      : undefined;
  const sources: FigureSources = {
    resolver: deps.resolver,
    receipts: deps.receipts,
    currentEvidence: () => snapshot.currentEvidence(),
  };
  const figures = figuresForRecord(sources, sessionId, result.manifest.kind, result.record, resolvedReport);
  const visualReport = visualReportFor(snapshot, sources, result);
  return {
    ok: true,
    status: 'ready',
    manifest: result.manifest,
    record: result.record,
    contentHash: result.contentHash,
    ...(resolvedReport ? { resolvedReport } : {}),
    ...(figures ? { figures } : {}),
    ...(visualReport ? { visualReport } : {}),
  };
}

/** A visual report's own view, or the latest ready one laid out on this exact report version. */
function visualReportFor(
  snapshot: InvestigationSnapshot,
  sources: FigureSources,
  result: { manifest: InvestigationArtifactManifest; record: InvestigationRecord; contentHash: string },
): VisualReportView | undefined {
  const { kind, artifactId } = result.manifest;
  if (kind !== 'report' && kind !== 'visual_report') return undefined;
  const context: VisualReportReadContext = {
    sessionId: snapshot.sessionId,
    sources,
    lookup: snapshot.lookup(),
    entries: snapshot.projection().artifacts,
    readRecord: (id, expectedHash) => snapshot.record(id, expectedHash),
  };
  const artifact = { artifactId, contentHash: result.contentHash };
  return kind === 'report'
    ? boundVisualReportView(context, artifact)
    : visualReportView(context, artifact, result.record as VisualReportRecord);
}
