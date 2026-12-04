import { RevisionLanes } from '../lib/revisionLanes';
import { useWorkflowStore } from './workflowStore';
import type { SessionTracePresentation } from '@shared/types/trace';

/**
 * Each session's projection has one lane shared by reads and pushes: main publishes a projection after every source
 * change, so a push that lands while a read is in flight is newer than that read's answer, and the answer is dropped.
 */
const lanes = new RevisionLanes();

/** Reads the session's right-rail projection; a read that a later read or push superseded changes nothing. */
export async function loadSessionTrace(sessionId: string): Promise<void> {
  const revision = lanes.begin(sessionId);
  useWorkflowStore.getState().beginSessionTraceLoad(sessionId);
  try {
    const { presentation } = await window.electronAPI.trace.getProjection(sessionId);
    if (lanes.isLatest(sessionId, revision)) {
      useWorkflowStore.getState().setSessionTracePresentation(sessionId, presentation);
    }
  } catch (reason) {
    if (lanes.isLatest(sessionId, revision)) useWorkflowStore.getState().failSessionTraceLoad(sessionId, reason);
  }
}

/** A projection main pushed through `trace:projectionChanged`. */
export function acceptPushedSessionTrace(presentation: SessionTracePresentation): void {
  lanes.begin(presentation.sessionId);
  useWorkflowStore.getState().setSessionTracePresentation(presentation.sessionId, presentation);
}

export function forgetSessionTrace(sessionId: string): void {
  lanes.forget(sessionId);
}
