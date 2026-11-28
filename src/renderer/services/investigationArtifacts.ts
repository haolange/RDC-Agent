import type { ElectronAPI } from '@shared/types/electron';
import type { InvestigationReadIpcResult, InvestigationReadRequest } from '@shared/types/renderdocInvestigation';
import type { InvestigationListRequest } from '@shared/types/trace';

export async function readInvestigationArtifact(
  api: ElectronAPI | undefined,
  request: InvestigationReadRequest,
): Promise<InvestigationReadIpcResult> {
  if (!api)
    return {
      ok: false,
      status: 'error',
      errorCode: 'INVESTIGATION_SESSION_DENIED',
      error: 'investigation:read is unavailable',
    };
  return api.investigation.read(request);
}

export async function listInvestigationArtifacts(api: ElectronAPI | undefined, request: InvestigationListRequest) {
  if (!api) throw new Error('Investigation API unavailable');
  return api.investigation.list(request);
}
