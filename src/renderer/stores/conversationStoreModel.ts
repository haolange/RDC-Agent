import {
  compareConversationMessages,
  resolveVisibleConversationMessages,
} from '@shared/conversation/conversationBranchResolver';
import type { SessionCacheState } from './sessionLru';
import type { AgentTimelineEntry } from '@shared/types/agent';
import type { ConversationMessage } from '@shared/types/conversation';
import type { ConversationBranchState } from '@shared/types/conversationBranch';
import type { ReasoningSummary } from '@shared/types/workflow';

const TERMINAL_ASSISTANT_STATUSES = new Set<ConversationMessage['status']>(['complete', 'error', 'stopped']);

export const ACTIVE_ASSISTANT_STATUSES = new Set<ConversationMessage['status']>(['draft', 'streaming']);

export const hasReplyInFlight = (messages: readonly ConversationMessage[]): boolean =>
  messages.some((message) => message.role === 'assistant' && ACTIVE_ASSISTANT_STATUSES.has(message.status));

export const sortConversationMessages = (messages: ConversationMessage[]): ConversationMessage[] =>
  messages.slice().sort(compareConversationMessages);

/** True when a late streaming/draft patch must not reopen a monotonically stopped turn. */
export function shouldRejectActivePatchForMonotonicStop(
  next: ConversationMessage,
  monotonicStoppedTurnIds: ReadonlySet<string>,
  monotonicStoppedRequestIds: ReadonlySet<string> = new Set(),
): boolean {
  const turnStopped = monotonicStoppedTurnIds.has(next.turnId);
  const requestStopped = Boolean(next.requestId && monotonicStoppedRequestIds.has(next.requestId));
  if (!turnStopped && !requestStopped) return false;
  if (next.role !== 'assistant') return false;
  if (TERMINAL_ASSISTANT_STATUSES.has(next.status)) return false;
  return ACTIVE_ASSISTANT_STATUSES.has(next.status);
}

/**
 * The active branch as the transcript shows it. A send's messages carry main's ids from the start
 * (`conversationTurnIds`), so main's version replaces the renderer's by id, whichever arrives first.
 */
export const projectVisibleMessages = (
  allMessages: ConversationMessage[],
  branchState: ConversationBranchState | null,
): ConversationMessage[] => resolveVisibleConversationMessages(allMessages, branchState);

export const mergeConversationMessages = (
  currentMessages: ConversationMessage[],
  nextMessages: ConversationMessage[],
  monotonicStoppedTurnIds: ReadonlySet<string> = new Set(),
  monotonicStoppedRequestIds: ReadonlySet<string> = new Set(),
): ConversationMessage[] => {
  const byId = new Map(currentMessages.map((message) => [message.id, message]));
  for (const message of nextMessages) {
    const existing = byId.get(message.id);
    if (shouldRejectActivePatchForMonotonicStop(message, monotonicStoppedTurnIds, monotonicStoppedRequestIds)) {
      continue;
    }
    const existingUpdatedAt = existing?.updatedAt ?? existing?.createdAt ?? 0;
    const nextUpdatedAt = message.updatedAt ?? message.createdAt;
    if (!existing || nextUpdatedAt >= existingUpdatedAt) byId.set(message.id, message);
  }
  return sortConversationMessages(Array.from(byId.values()));
};

export interface ConversationSessionSlice {
  allConversationMessages: ConversationMessage[];
  conversationMessages: ConversationMessage[];
  branchState: ConversationBranchState | null;
  timeline: AgentTimelineEntry[];
  reasoningSummaries: ReasoningSummary[];
  monotonicStoppedTurnIds: string[];
  monotonicStoppedRequestIds: string[];
  revokedRequestIds: string[];
  latestMessageActivityAt: number;
  /** The session whose history and trace this renderer last loaded from main (cleared on every switch). */
  surfaceSessionId: string | null;
}

export interface ConversationState extends ConversationSessionSlice, SessionCacheState<ConversationSessionSlice> {
  /** The session whose saved history is being read; the transcript shows a placeholder, not the empty home. */
  historyLoadingSessionId: string | null;
  setHistoryLoadingSessionId: (sessionId: string | null) => void;
  activateSession: (sessionId: string | null) => void;
  hydrateSessionSnapshot: (
    sessionId: string,
    messages: ConversationMessage[],
    branchState?: ConversationBranchState | null,
    markSurfaceLoaded?: boolean,
  ) => void;
  upsertSessionMessages: (sessionId: string, messages: ConversationMessage[]) => void;
  removeSession: (sessionId: string) => void;
  setConversationMessages: (messages: ConversationMessage[]) => void;
  setBranchState: (branchState: ConversationBranchState | null) => void;
  setConversationSnapshot: (messages: ConversationMessage[], branchState?: ConversationBranchState | null) => void;
  addConversationMessage: (message: ConversationMessage) => void;
  upsertConversationMessage: (message: ConversationMessage) => void;
  upsertConversationMessages: (messages: ConversationMessage[]) => void;
  patchAssistantMessageByTurnId: (turnId: string, patch: Partial<ConversationMessage>) => void;
  updateAssistantMessageByTurnId: (
    turnId: string,
    updater: (message: ConversationMessage) => ConversationMessage,
  ) => void;
  markTurnMonotonicallyStopped: (turnId: string) => void;
  markRequestMonotonicallyStopped: (requestId: string) => void;
  markRequestRevoked: (requestId: string) => void;
  consumeRevokedRequest: (requestId: string) => boolean;
  addTimelineEntry: (entry: AgentTimelineEntry) => void;
  setTimeline: (timeline: AgentTimelineEntry[]) => void;
  setReasoningSummaries: (summaries: ReasoningSummary[]) => void;
  reset: () => void;
}

export const createEmptyConversationSlice = (): ConversationSessionSlice => ({
  allConversationMessages: [],
  conversationMessages: [],
  branchState: null,
  timeline: [],
  reasoningSummaries: [],
  monotonicStoppedTurnIds: [],
  monotonicStoppedRequestIds: [],
  revokedRequestIds: [],
  latestMessageActivityAt: 0,
  surfaceSessionId: null,
});

export const extractConversationSlice = (state: ConversationSessionSlice): ConversationSessionSlice => ({
  allConversationMessages: state.allConversationMessages,
  conversationMessages: state.conversationMessages,
  branchState: state.branchState,
  timeline: state.timeline,
  reasoningSummaries: state.reasoningSummaries,
  monotonicStoppedTurnIds: state.monotonicStoppedTurnIds,
  monotonicStoppedRequestIds: state.monotonicStoppedRequestIds,
  revokedRequestIds: state.revokedRequestIds,
  latestMessageActivityAt: state.latestMessageActivityAt,
  surfaceSessionId: state.surfaceSessionId,
});

export const initialConversationState = {
  ...createEmptyConversationSlice(),
  activeSessionId: null as string | null,
  bySessionId: {} as Record<string, ConversationSessionSlice>,
  lruOrder: [] as string[],
  historyLoadingSessionId: null as string | null,
};
