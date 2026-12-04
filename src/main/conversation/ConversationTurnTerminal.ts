import { ROOT_BRANCH_ID } from '@shared/types/conversationBranch';
import { conversationHistoryStore } from '../sessions/store/sessionStores';
import { workflowProjectionPublisher } from '../agent-runtime/orchestration/WorkflowProjectionPublisher';
import { traceProjectionRefreshService } from '../agent-runtime/orchestration/TraceProjectionRefreshService';
import { normalizeBranchId } from '../sessions/store/ConversationBranchResolver';
import type { ConversationMessage, ConversationStreamEvent } from '@shared/types/conversation';
import type { RunSummary } from '@shared/types/session';
import type { ConversationTurnOutput } from './ConversationTurnRunner';

export function persistConversationSnapshot(
  sessionId: string | null | undefined,
  message: ConversationMessage,
): Error | null {
  if (!sessionId) {
    return null;
  }
  try {
    conversationHistoryStore.appendConversationMessage(sessionId, message);
    return null;
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (/^Session not found for conversation history:/i.test(normalized.message)) {
      console.info(`[ConversationService] Ignored conversation write after session teardown for ${sessionId}.`);
      return null;
    }
    console.error(`[ConversationService] Failed to persist conversation snapshot for ${sessionId}:`, normalized);
    return normalized;
  }
}

export function assertTerminalContextOwnership(
  sessionId: string,
  turnId: string,
  userMessageId: string,
  assistantMessageId: string,
  branchId: string,
): void {
  const history = conversationHistoryStore.readConversationHistory(sessionId);
  const user = history.find((message) => message.id === userMessageId);
  const assistant = history.find((message) => message.id === assistantMessageId);
  const normalizedBranchId = normalizeBranchId(branchId);
  if (
    !user ||
    user.role !== 'user' ||
    user.turnId !== turnId ||
    normalizeBranchId(user.branchId) !== normalizedBranchId ||
    !assistant ||
    assistant.role !== 'assistant' ||
    assistant.turnId !== turnId ||
    normalizeBranchId(assistant.branchId) !== normalizedBranchId
  ) {
    throw new Error(`Conversation message ownership changed before context journal append for turn ${turnId}.`);
  }
  if (normalizedBranchId === ROOT_BRANCH_ID) return;
  const branchState = conversationHistoryStore.readConversationBranchState(sessionId);
  const concreteBranch = branchState?.forks
    .flatMap((fork) => fork.branches)
    .find((branch) => branch.branchId === normalizedBranchId);
  const anchor = history.find((message) => message.id === concreteBranch?.anchorUserMessageId);
  // The anchor owns the fork's first turn. Later turns keep that branch ID,
  // but have their own user message and turn IDs.
  if (
    !concreteBranch ||
    !anchor ||
    anchor.role !== 'user' ||
    anchor.turnId !== concreteBranch.rootTurnId ||
    normalizeBranchId(anchor.branchId) !== normalizedBranchId ||
    user.createdAt < anchor.createdAt
  ) {
    throw new Error(`Conversation branch ownership changed before context journal append for turn ${turnId}.`);
  }
}

export function emitConversationEvent(event: ConversationStreamEvent) {
  workflowProjectionPublisher.publishConversationEvent(event);
}

/**
 * Rebuilds and pushes the session's right-rail projection through the one per-session refresh queue, so pushes leave
 * in source order; a turn without a persisted session has no rail.
 */
export function publishTraceProjection(sessionId: string | null | undefined): void {
  if (sessionId) traceProjectionRefreshService.schedule(sessionId);
}

export function publishRunStatus(sessionId: string, runId: string, status: RunSummary['status']): void {
  workflowProjectionPublisher.publishRunStatus({ sessionId, runId, status });
}

/** How a running turn reaches the session files, the conversation event stream and the trace projection. */
export const conversationTurnOutput: ConversationTurnOutput = {
  persistConversationSnapshot,
  emitConversationEvent,
  publishRunStatus,
  publishTraceProjection,
  assertTerminalContextOwnership,
};
