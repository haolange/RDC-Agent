import { RECEIPT_URI_PREFIX, gpuExecutionReceipts, type GpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { delegatedOutputRefs } from '../sessions/artifacts/DelegatedArtifactAccess';
import { investigationArtifactService, type InvestigationArtifactService } from './InvestigationArtifactService';
import type { ExperimentRecord } from '@shared/types/renderdocInvestigation';

export interface OpenSignedExperiment {
  experimentId: string;
  /** The current record's status, or null when no current record names the experiment. */
  status: 'designed' | 'running' | null;
}

/**
 * The experiments a delegated child signed phase receipts for that are still open in the owner's investigation: no
 * current record, or one still designed or running. The child ran them and holds their readings, so it closes them
 * before it returns; left open, the replay change surfaces only when the parent writes its report.
 */
export async function openSignedExperiments(
  childSessionId: string,
  ownerSessionId: string,
  sources: { service: InvestigationArtifactService; receipts: GpuExecutionReceipts } = {
    service: investigationArtifactService,
    receipts: gpuExecutionReceipts,
  },
): Promise<OpenSignedExperiment[]> {
  const signed = new Set(
    delegatedOutputRefs(childSessionId, RECEIPT_URI_PREFIX).map(
      ({ uri, hash }) => sources.receipts.read(ownerSessionId, { uri, expectedHash: `sha256:${hash}` }).experimentId,
    ),
  );
  if (!signed.size) return [];
  const snapshot = await sources.service.snapshot(ownerSessionId);
  return [...signed].flatMap((experimentId): OpenSignedExperiment[] => {
    const entry = snapshot.currentRecordVersion('experiment', experimentId);
    if (!entry) return [{ experimentId, status: null }];
    const { status } = snapshot.record(entry.artifactId).record as ExperimentRecord;
    return status === 'designed' || status === 'running' ? [{ experimentId, status }] : [];
  });
}
