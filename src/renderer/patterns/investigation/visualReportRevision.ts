import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import type { useWorkflowStore } from '../../stores/workflowStore';

export const reportVersionKey = (artifactId: string, hash: string): string =>
  `${artifactId}#${bareInvestigationHash(hash)}`;

/** The revision projected by main for the ready visual reports bound to one exact report version. */
export function visualReportRevision(
  state: ReturnType<typeof useWorkflowStore.getState>,
  sessionId: string,
  reportVersion: string,
): string {
  const slice = state.activeSessionId === sessionId ? state : state.bySessionId[sessionId];
  const artifacts = slice?.tracePresentation?.rightPanel.artifacts;
  if (artifacts?.storeDegraded) return 'unavailable';
  return artifacts?.surfaceRevisions?.visualByReportVersion[reportVersion] ?? '';
}
