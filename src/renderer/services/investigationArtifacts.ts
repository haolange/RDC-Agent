import type { ElectronAPI } from '@shared/types/electron';
import type { ChatSurfaceReadRequest, ChatSurfaceReadResult } from '@shared/types/investigationVisualReport';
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

/** A chat surface an answer links, resolved by main against the session's current records and tool results. */
export async function readChatSurface(
  api: ElectronAPI | undefined,
  request: ChatSurfaceReadRequest,
): Promise<ChatSurfaceReadResult> {
  if (!api)
    return {
      ok: false,
      status: 'error',
      errorCode: 'INVESTIGATION_SESSION_DENIED',
      error: 'investigation:readSurface is unavailable',
    };
  return api.investigation.readSurface(request);
}

export async function listInvestigationArtifacts(api: ElectronAPI | undefined, request: InvestigationListRequest) {
  if (!api) throw new Error('Investigation API unavailable');
  return api.investigation.list(request);
}
