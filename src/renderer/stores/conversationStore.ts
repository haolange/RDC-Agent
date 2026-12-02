import { create } from 'zustand';
import {
  ACTIVE_ASSISTANT_STATUSES,
  createEmptyConversationSlice,
  extractConversationSlice,
  hasReplyInFlight,
  initialConversationState,
  mergeConversationMessages,
  projectVisibleMessages,
  sortConversationMessages,
  type ConversationSessionSlice,
  type ConversationState,
} from './conversationStoreModel';
import { activateSessionSlice, applyActiveSlicePatch, removeSessionSlice, updateSessionSlice } from './sessionLru';
import type { ConversationMessage } from '@shared/types/conversation';

export { shouldRejectActivePatchForMonotonicStop } from './conversationStoreModel';

export const selectOrderedConversationMessages = (state: ConversationState): ConversationMessage[] =>
  state.conversationMessages;

export const selectConversationMessageCount = (state: ConversationState): number => state.conversationMessages.length;

export const selectLatestMessageActivityAt = (state: ConversationState): number => state.latestMessageActivityAt;

const latestActivityAt = (messages: readonly ConversationMessage[]): number => {
  let max = 0;
  for (const message of messages) {
    const candidate = message.updatedAt ?? message.createdAt;
    if (candidate > max) max = candidate;
  }
  return max;
};

const projectMessages = (
  allConversationMessages: ConversationMessage[],
  branchState: ConversationSessionSlice['branchState'],
) => {
  const conversationMessages = projectVisibleMessages(allConversationMessages, branchState);
  return {
    allConversationMessages,
    conversationMessages,
    latestMessageActivityAt: latestActivityAt(conversationMessages),
  };
};

const isProtectedConversation = (_sessionId: string, slice: ConversationSessionSlice): boolean =>
  hasReplyInFlight(slice.allConversationMessages);

const commitActive = (state: ConversationState, patch: Partial<ConversationSessionSlice>) =>
  applyActiveSlicePatch(state, patch, extractConversationSlice, isProtectedConversation);

export const useConversationStore = create<ConversationState>((set, get) => ({
  ...initialConversationState,
  setHistoryLoadingSessionId: (historyLoadingSessionId) => set({ historyLoadingSessionId }),
  activateSession: (sessionId) =>
    set((state) =>
      activateSessionSlice(
        state,
        sessionId,
        createEmptyConversationSlice,
        extractConversationSlice,
        isProtectedConversation,
      ),
    ),
  hydrateSessionSnapshot: (sessionId, messages, branchState, markSurfaceLoaded = true) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        createEmptyConversationSlice,
        extractConversationSlice,
        (slice) => {
          const nextBranch = branchState === undefined ? slice.branchState : branchState;
          const allConversationMessages = sortConversationMessages(messages);
          return {
            ...slice,
            ...projectMessages(allConversationMessages, nextBranch),
            branchState: nextBranch,
            ...(markSurfaceLoaded ? { surfaceSessionId: sessionId } : {}),
          };
        },
        isProtectedConversation,
      ),
    ),
  upsertSessionMessages: (sessionId, messages) =>
    set((state) =>
      updateSessionSlice(
        state,
        sessionId,
        createEmptyConversationSlice,
        extractConversationSlice,
        (slice) => {
          const allConversationMessages = mergeConversationMessages(
            slice.allConversationMessages,
            messages,
            new Set(slice.monotonicStoppedTurnIds),
            new Set(slice.monotonicStoppedRequestIds),
          );
          return { ...slice, ...projectMessages(allConversationMessages, slice.branchState) };
        },
        isProtectedConversation,
      ),
    ),
  removeSession: (sessionId) => set((state) => removeSessionSlice(state, sessionId, createEmptyConversationSlice)),

  setConversationMessages: (messages) =>
    set((state) => commitActive(state, projectMessages(sortConversationMessages(messages), state.branchState))),
  setBranchState: (branchState) =>
    set((state) => {
      const conversationMessages = projectVisibleMessages(state.allConversationMessages, branchState);
      return commitActive(state, {
        branchState,
        conversationMessages,
        latestMessageActivityAt: latestActivityAt(conversationMessages),
      });
    }),
  setConversationSnapshot: (messages, branchState) =>
    set((state) => {
      const nextBranch = branchState === undefined ? state.branchState : branchState;
      return commitActive(state, {
        ...projectMessages(sortConversationMessages(messages), nextBranch),
        branchState: nextBranch,
      });
    }),
  addConversationMessage: (message) =>
    set((state) =>
      commitActive(
        state,
        projectMessages(
          mergeConversationMessages(
            state.allConversationMessages,
            [message],
            new Set(state.monotonicStoppedTurnIds),
            new Set(state.monotonicStoppedRequestIds),
          ),
          state.branchState,
        ),
      ),
    ),
  upsertConversationMessage: (message) =>
    set((state) =>
      commitActive(
        state,
        projectMessages(
          mergeConversationMessages(
            state.allConversationMessages,
            [message],
            new Set(state.monotonicStoppedTurnIds),
            new Set(state.monotonicStoppedRequestIds),
          ),
          state.branchState,
        ),
      ),
    ),
  upsertConversationMessages: (messages) =>
    set((state) =>
      commitActive(
        state,
        projectMessages(
          mergeConversationMessages(
            state.allConversationMessages,
            messages,
            new Set(state.monotonicStoppedTurnIds),
            new Set(state.monotonicStoppedRequestIds),
          ),
          state.branchState,
        ),
      ),
    ),
  patchAssistantMessageByTurnId: (turnId, patch) =>
    set((state) => {
      const assistant = state.allConversationMessages.find((m) => m.turnId === turnId && m.role === 'assistant');
      const requestStopped = Boolean(
        assistant?.requestId && state.monotonicStoppedRequestIds.includes(assistant.requestId),
      );
      if (
        (state.monotonicStoppedTurnIds.includes(turnId) || requestStopped) &&
        patch.status &&
        ACTIVE_ASSISTANT_STATUSES.has(patch.status)
      ) {
        return {};
      }
      const nextAll = sortConversationMessages(
        state.allConversationMessages.map((m) =>
          m.turnId === turnId && m.role === 'assistant' ? { ...m, ...patch, updatedAt: Date.now() } : m,
        ),
      );
      return commitActive(state, projectMessages(nextAll, state.branchState));
    }),
  updateAssistantMessageByTurnId: (turnId, updater) =>
    set((state) => {
      const nextAll = sortConversationMessages(
        state.allConversationMessages.map((m) => (m.turnId === turnId && m.role === 'assistant' ? updater(m) : m)),
      );
      return commitActive(state, projectMessages(nextAll, state.branchState));
    }),
  markTurnMonotonicallyStopped: (turnId) =>
    set((state) =>
      state.monotonicStoppedTurnIds.includes(turnId)
        ? {}
        : commitActive(state, { monotonicStoppedTurnIds: [...state.monotonicStoppedTurnIds, turnId] }),
    ),
  markRequestMonotonicallyStopped: (requestId) =>
    set((state) =>
      state.monotonicStoppedRequestIds.includes(requestId)
        ? {}
        : commitActive(state, { monotonicStoppedRequestIds: [...state.monotonicStoppedRequestIds, requestId] }),
    ),
  markRequestRevoked: (requestId) =>
    set((state) =>
      state.revokedRequestIds.includes(requestId)
        ? {}
        : commitActive(state, { revokedRequestIds: [...state.revokedRequestIds, requestId] }),
    ),
  consumeRevokedRequest: (requestId) => {
    const state = get();
    if (!state.revokedRequestIds.includes(requestId)) return false;
    set((current) =>
      commitActive(current, { revokedRequestIds: current.revokedRequestIds.filter((id) => id !== requestId) }),
    );
    return true;
  },
  addTimelineEntry: (entry) => set((state) => commitActive(state, { timeline: [...state.timeline, entry] })),
  setTimeline: (timeline) => set((state) => commitActive(state, { timeline })),
  setReasoningSummaries: (reasoningSummaries) => set((state) => commitActive(state, { reasoningSummaries })),
  reset: () => set({ ...initialConversationState }),
}));
