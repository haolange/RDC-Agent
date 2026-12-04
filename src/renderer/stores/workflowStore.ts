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

function sameRightPanel(current: RightPanelViewModel, next: RightPanelViewModel): boolean {
  return (
    current === next ||
    (current.tasks === next.tasks &&
      current.artifacts === next.artifacts &&
      current.outputs === next.outputs &&
      current.context === next.context)
  );
}

function sameTracePresentation(current: SessionTracePresentation | null, next: SessionTracePresentation): boolean {
  if (current === next) return true;
  if (!current) return false;
  return (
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
