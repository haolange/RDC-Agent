import { rdcExecutionReceipts, type RdcExecutionReceipts } from '../rdc/RdcExecutionReceipts';
import { sessionArtifactResolver, type SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { investigationArtifactService, type InvestigationArtifactService } from './InvestigationArtifactService';
import { figuresForRecord } from './figures/investigationFigures';
import { resolveReport } from './reportResolution';
import type { InvestigationReadIpcResult, InvestigationReport } from '@shared/types/renderdocInvestigation';

export interface RendererReadDeps {
  service: InvestigationArtifactService;
  resolver: SessionArtifactResolver;
  receipts: RdcExecutionReceipts;
}

const DEFAULT_DEPS: RendererReadDeps = {
  service: investigationArtifactService,
  resolver: sessionArtifactResolver,
  receipts: rdcExecutionReceipts,
};

/**
 * One record as the reader shows it: the verified bytes, a report's resolved closure, and the figures main derives
 * from the record and its receipts. Store and integrity failures throw for the caller's error mapping; a related
 * record or receipt that no longer verifies is counted or marked inside the result instead.
 */
export function readInvestigationForRenderer(
  sessionId: string,
  artifactId: string,
  expectedHash: string,
  deps: RendererReadDeps = DEFAULT_DEPS,
): InvestigationReadIpcResult {
  const { service } = deps;
  const result = service.readRecord(sessionId, artifactId, expectedHash);
  const resolvedReport =
    result.manifest.kind === 'report'
      ? resolveReport(service.createLookup(sessionId), result.record as InvestigationReport)
      : undefined;
  const figures = figuresForRecord(
    {
      resolver: deps.resolver,
      receipts: deps.receipts,
      currentEvidence: () => service.currentEvidence(sessionId),
    },
    sessionId,
    result.manifest.kind,
    result.record,
    resolvedReport,
  );
  return {
    ok: true,
    status: 'ready',
    manifest: result.manifest,
    record: result.record,
    contentHash: result.contentHash,
    ...(resolvedReport ? { resolvedReport } : {}),
    ...(figures ? { figures } : {}),
  };
}
