import { create } from 'zustand';
import {
  acceptsContextUsage,
  applyContextUsage,
  createEmptyContextUsageProjection,
  markContextTurnTerminal,
  setContextPreparationPhase,
  setPreparedContext,
  type ContextUsageProjectionState,
  type ConversationPreparationPhase,
} from './contextUsageProjectionModel';
import {
  activateSessionSlice,
  applyActiveSlicePatch,
  removeSessionSlice,
  updateSessionSlice,
  type SessionCacheState,
} from './sessionLru';
import type { RunContextUsageSummary, RunSummary } from '@shared/types/session';

export interface SessionRunSlice extends ContextUsageProjectionState {
  currentRun: RunSummary | null;
}

interface SessionState extends SessionRunSlice, SessionCacheState<SessionRunSlice> {
  activateSession: (sessionId: string | null) => void;
  setSessionCurrentRun: (sessionId: string, currentRun: RunSummary | null) => void;
  updateSessionRunStatus: (sessionId: string, runId: string, status: RunSummary['status'], stopReason?: string) => void;
  setSessionRunUsage: (
    sessionId: string,
    usage: RunContextUsageSummary | null,
    activeRunId: string | null,
    stale?: boolean,
  ) => void;
  markSessionTurnTerminal: (sessionId: string, turnId: string, awaitLateUsage?: boolean) => void;
  removeSession: (sessionId: string) => void;

  setCurrentRun: (run: RunSummary | null) => void;
  setCurrentRunUsage: (usage: RunContextUsageSummary | null, stale?: boolean) => void;
  setPreparedTurnContext: (summary: ContextUsageProjectionState['preparedTurnContext']) => void;
  setConversationPreparationPhase: (phase: ConversationPreparationPhase) => void;
  markConversationTurnTerminal: (turnId: string, awaitLateUsage?: boolean) => void;
  clearUsageSnapshot: () => void;
  hydrateContextUsage: (contextUsage: ContextUsageProjectionState) => void;
  reset: () => void;
}

const ACTIVE_RUN_STATUSES = new Set<RunSummary['status']>([
  'planning',
  'awaiting_input',
  'awaiting_approval',
  'queued',
  'running',
  'stopping',
]);

const emptySessionRunSlice = (): SessionRunSlice => ({
  currentRun: null,
  ...createEmptyContextUsageProjection(),
});

const extractSessionRunSlice = (state: SessionRunSlice): SessionRunSlice => ({
  currentRun: state.currentRun,
  currentRunUsage: state.currentRunUsage,
  lastKnownUsage: state.lastKnownUsage,
  usageStale: state.usageStale,
  preparedTurnContext: state.preparedTurnContext,
  conversationPreparationPhase: state.conversationPreparationPhase,
  conversationTerminalTurnId: state.conversationTerminalTurnId,
});

const isProtectedSessionRun = (_sessionId: string, slice: SessionRunSlice): boolean =>
  Boolean(slice.currentRun && ACTIVE_RUN_STATUSES.has(slice.currentRun.status));

const commitActive = (state: SessionState, patch: Partial<SessionRunSlice>) =>
  applyActiveSlicePatch(state, patch, extractSessionRunSlice, isProtectedSessionRun);

export const useSessionStore = create<SessionState>((set) => ({
  ...emptySessionRunSlice(),
  activeSessionId: null,
  bySessionId: {},
  lruOrder: [],

  activateSession: (sessionId) =>
    set((state) =>
      activateSessionSlice(state, sessionId, emptySessionRunSlice, extractSessionRunSlice, isProtectedSessionRun),
    ),
  setSessionCurrentRun: (sessionId, currentRun) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptySessionRunSlice,
        extractSessionRunSlice,
        (slice) => ({ ...slice, currentRun }),
        isProtectedSessionRun,
      ),
    ),
  updateSessionRunStatus: (sessionId, runId, status, stopReason) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptySessionRunSlice,
        extractSessionRunSlice,
        (slice) => {
          const current = slice.currentRun;
          if (current?.runId !== runId) return slice;
          return {
            ...slice,
            currentRun: {
              ...current,
              status,
              stopReason: stopReason || current.stopReason,
              stoppedAt: ['cancelled', 'interrupted'].includes(status) ? Date.now() : current.stoppedAt,
            },
          };
        },
        isProtectedSessionRun,
      ),
    ),
  setSessionRunUsage: (sessionId, usage, activeRunId, stale = false) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptySessionRunSlice,
        extractSessionRunSlice,
        (slice) => {
          if (!usage) return { ...slice, ...applyContextUsage(slice, null, stale) };
          const expectedRunId = activeRunId ?? slice.currentRun?.runId ?? null;
          if (!acceptsContextUsage(slice, usage, expectedRunId)) return slice;
          return { ...slice, ...applyContextUsage(slice, usage, stale) };
        },
        isProtectedSessionRun,
      ),
    ),
  markSessionTurnTerminal: (sessionId, turnId, awaitLateUsage = true) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        emptySessionRunSlice,
        extractSessionRunSlice,
        (slice) => ({ ...slice, ...markContextTurnTerminal(slice, turnId, awaitLateUsage) }),
        isProtectedSessionRun,
      ),
    ),
  removeSession: (sessionId) => set((state) => removeSessionSlice(state, sessionId, emptySessionRunSlice)),

  setCurrentRun: (currentRun) => set((state) => commitActive(state, { currentRun })),
  setCurrentRunUsage: (usage, stale = false) =>
    set((state) => commitActive(state, applyContextUsage(state, usage, stale))),
  setPreparedTurnContext: (preparedTurnContext) =>
    set((state) => commitActive(state, setPreparedContext(state, preparedTurnContext))),
  setConversationPreparationPhase: (conversationPreparationPhase) =>
    set((state) => commitActive(state, setContextPreparationPhase(state, conversationPreparationPhase))),
  markConversationTurnTerminal: (turnId, awaitLateUsage = true) =>
    set((state) => commitActive(state, markContextTurnTerminal(state, turnId, awaitLateUsage))),
  clearUsageSnapshot: () => set((state) => commitActive(state, createEmptyContextUsageProjection())),
  hydrateContextUsage: (contextUsage) => set((state) => commitActive(state, contextUsage)),
  reset: () => set({ ...emptySessionRunSlice(), activeSessionId: null, bySessionId: {}, lruOrder: [] }),
}));
