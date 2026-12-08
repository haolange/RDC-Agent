import { create } from 'zustand';
import {
  activateSessionSlice,
  applyActiveSlicePatch,
  removeSessionSlice,
  updateSessionSlice,
  type SessionCacheState,
} from './sessionLru';
import type { SessionTracePresentation } from '@shared/types/trace';
import type { RightPanelViewModel } from '@shared/types/trace';
import type { WorkflowState } from '@shared/types/workflow';

/**
 * Where the session's right-rail projection stands. A slice starts `loading`; the first projection makes it `ready`,
 * and a failed read leaves `failed` with its reason until the next read begins. Once a projection is held, a later
 * read keeps showing it while it runs.
 */
export type TraceLoad = { status: 'loading' } | { status: 'ready' } | { status: 'failed'; reason: unknown };

interface WorkflowSessionSlice {
  workflowState: WorkflowState | null;
  tracePresentation: SessionTracePresentation | null;
  traceLoad: TraceLoad;
}

interface WorkflowStoreState extends WorkflowSessionSlice, SessionCacheState<WorkflowSessionSlice> {
  activateSession: (sessionId: string | null) => void;
  setSessionWorkflowState: (sessionId: string, workflowState: WorkflowState | null) => void;
  setSessionTracePresentation: (sessionId: string, presentation: SessionTracePresentation) => void;
  beginSessionTraceLoad: (sessionId: string) => void;
  failSessionTraceLoad: (sessionId: string, reason: unknown) => void;
  removeSession: (sessionId: string) => void;
  setWorkflowState: (workflowState: WorkflowState | null) => void;
  reset: () => void;
}

const TRACE_LOADING: TraceLoad = { status: 'loading' };
const TRACE_READY: TraceLoad = { status: 'ready' };

const emptyWorkflowSlice = (): WorkflowSessionSlice => ({
  workflowState: null,
  tracePresentation: null,
  traceLoad: TRACE_LOADING,
});
const extractWorkflowSlice = (state: WorkflowSessionSlice): WorkflowSessionSlice => ({
  workflowState: state.workflowState,
  tracePresentation: state.tracePresentation,
  traceLoad: state.traceLoad,
});
const notProtected = (): boolean => false;

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keysA = Object.keys(aRecord);
  const keysB = Object.keys(bRecord);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!sameJsonValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

function sameRightPanel(current: RightPanelViewModel, next: RightPanelViewModel): boolean {
  return (
    current === next ||
    (sameJsonValue(current.tasks, next.tasks) &&
      sameJsonValue(current.artifacts, next.artifacts) &&
      sameJsonValue(current.outputs, next.outputs) &&
      sameJsonValue(current.context, next.context))
  );
}

function sameTracePresentation(current: SessionTracePresentation | null, next: SessionTracePresentation): boolean {
  if (current === next) return true;
  if (!current) return false;
  return (
    current.projectId === next.projectId &&
    current.sessionId === next.sessionId &&
    current.updatedAt === next.updatedAt &&
    sameRightPanel(current.rightPanel, next.rightPanel)
  );
}

export const useWorkflowStore = create<WorkflowStoreState>((set) => ({
  ...emptyWorkflowSlice(),
  activeSessionId: null,
  bySessionId: {},
  lruOrder: [],

  activateSession: (sessionId) =>
    set((state) => activateSessionSlice(state, sessionId, emptyWorkflowSlice, extractWorkflowSlice, notProtected)),
  setSessionWorkflowState: (sessionId, workflowState) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyWorkflowSlice,
        extractWorkflowSlice,
        (slice) => ({ ...slice, workflowState }),
        notProtected,
      ),
    ),
  setSessionTracePresentation: (sessionId, presentation) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyWorkflowSlice,
        extractWorkflowSlice,
        (slice) =>
          slice.traceLoad.status === 'ready' && sameTracePresentation(slice.tracePresentation, presentation)
            ? slice
            : { ...slice, tracePresentation: presentation, traceLoad: TRACE_READY },
        notProtected,
      ),
    ),
  beginSessionTraceLoad: (sessionId) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyWorkflowSlice,
        extractWorkflowSlice,
        (slice) => (slice.traceLoad.status === 'failed' ? { ...slice, traceLoad: TRACE_LOADING } : slice),
        notProtected,
      ),
    ),
  failSessionTraceLoad: (sessionId, reason) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptyWorkflowSlice,
        extractWorkflowSlice,
        (slice) => ({ ...slice, traceLoad: { status: 'failed', reason } }),
        notProtected,
      ),
    ),
  removeSession: (sessionId) => set((state) => removeSessionSlice(state, sessionId, emptyWorkflowSlice)),
  setWorkflowState: (workflowState) =>
    set((state) => applyActiveSlicePatch(state, { workflowState }, extractWorkflowSlice, notProtected)),
  reset: () => set({ ...emptyWorkflowSlice(), activeSessionId: null, bySessionId: {}, lruOrder: [] }),
}));
