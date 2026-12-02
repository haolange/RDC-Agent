import { create } from 'zustand';
import {
  activateSessionSlice,
  applyActiveSlicePatch,
  removeSessionSlice,
  updateSessionSlice,
  type SessionCacheState,
} from './sessionLru';
import type { AgentRunPresentation } from '@shared/types/agenticTrace';
import type { RightPanelViewModel } from '@shared/types/trace';
import type { WorkflowState } from '@shared/types/workflow';

interface WorkflowSessionSlice {
  workflowState: WorkflowState | null;
  tracePresentation: AgentRunPresentation | null;
}

interface WorkflowStoreState extends WorkflowSessionSlice, SessionCacheState<WorkflowSessionSlice> {
  activateSession: (sessionId: string | null) => void;
  setSessionWorkflowState: (sessionId: string, workflowState: WorkflowState | null) => void;
  setSessionTracePresentation: (sessionId: string, presentation: AgentRunPresentation | null) => void;
  removeSession: (sessionId: string) => void;
  setWorkflowState: (workflowState: WorkflowState | null) => void;
  setTracePresentation: (presentation: AgentRunPresentation | null) => void;
  reset: () => void;
}

const emptyWorkflowSlice = (): WorkflowSessionSlice => ({ workflowState: null, tracePresentation: null });
const extractWorkflowSlice = (state: WorkflowSessionSlice): WorkflowSessionSlice => ({
  workflowState: state.workflowState,
  tracePresentation: state.tracePresentation,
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

function sameTracePresentation(current: AgentRunPresentation | null, next: AgentRunPresentation | null): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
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
          sameTracePresentation(slice.tracePresentation, presentation)
            ? slice
            : { ...slice, tracePresentation: presentation },
        notProtected,
      ),
    ),
  removeSession: (sessionId) => set((state) => removeSessionSlice(state, sessionId, emptyWorkflowSlice)),
  setWorkflowState: (workflowState) =>
    set((state) => applyActiveSlicePatch(state, { workflowState }, extractWorkflowSlice, notProtected)),
  setTracePresentation: (presentation) =>
    set((state) =>
      sameTracePresentation(state.tracePresentation, presentation)
        ? state
        : applyActiveSlicePatch(state, { tracePresentation: presentation }, extractWorkflowSlice, notProtected),
    ),
  reset: () => set({ ...emptyWorkflowSlice(), activeSessionId: null, bySessionId: {}, lruOrder: [] }),
}));
