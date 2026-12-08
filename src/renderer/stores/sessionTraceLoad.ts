import { RevisionLanes } from '../lib/revisionLanes';
import { useWorkflowStore } from './workflowStore';
import type { SessionTracePresentation } from '@shared/types/trace';

/**
 * Each session's projection has one lane shared by reads and pushes: main publishes a projection after every source
 * change, so a push that lands while a read is in flight is newer than that read's answer, and the answer is dropped.
 */
const lanes = new RevisionLanes();
const inFlightLoads = new Map<string, Promise<void>>();

/** Reads the session's right-rail projection; a read that a later read or push superseded changes nothing. */
export function loadSessionTrace(sessionId: string, options?: { force?: boolean }): Promise<void> {
  if (!options?.force) {
    const existing = inFlightLoads.get(sessionId);
    if (existing) return existing;
  }
  const revision = lanes.begin(sessionId);
  useWorkflowStore.getState().beginSessionTraceLoad(sessionId);
  const load = window.electronAPI.trace
    .getProjection(sessionId)
    .then(({ presentation }) => {
      if (lanes.isLatest(sessionId, revision)) {
        useWorkflowStore.getState().setSessionTracePresentation(sessionId, presentation);
      }
    })
    .catch((reason: unknown) => {
      if (lanes.isLatest(sessionId, revision)) useWorkflowStore.getState().failSessionTraceLoad(sessionId, reason);
    })
    .finally(() => {
      if (inFlightLoads.get(sessionId) === load) inFlightLoads.delete(sessionId);
    });
  inFlightLoads.set(sessionId, load);
  return load;
}

/** A projection main pushed through `trace:projectionChanged`. */
export function acceptPushedSessionTrace(presentation: SessionTracePresentation): void {
  inFlightLoads.delete(presentation.sessionId);
  lanes.begin(presentation.sessionId);
  useWorkflowStore.getState().setSessionTracePresentation(presentation.sessionId, presentation);
}

export function forgetSessionTrace(sessionId: string): void {
  inFlightLoads.delete(sessionId);
  lanes.forget(sessionId);
}
