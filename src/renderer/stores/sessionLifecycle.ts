import { useCaptureStore } from './captureStore';
import { useComposerSessionContextStore } from './composerSessionContextStore';
import { useConversationStore } from './conversationStore';
import { usePlanReviewStore } from './planReviewStore';
import { useSessionStore } from './sessionStore';
import { useWorkflowStore } from './workflowStore';
import type { AgentRunPresentation } from '@shared/types/agenticTrace';
import type { ConversationMessage } from '@shared/types/conversation';
import type { ConversationBranchState } from '@shared/types/conversationBranch';
import type { PlanReviewProjection } from '@shared/types/planReview';

/** Session load and branch switch write conversation and trace through this function. */
export function hydrateLoadedSessionSurface(input: {
  sessionId: string;
  messages: ConversationMessage[];
  branchState?: ConversationBranchState | null;
  planReview?: PlanReviewProjection | null;
  tracePresentation?: AgentRunPresentation | null;
  applyTrace?: boolean;
}): void {
  if (input.planReview) usePlanReviewStore.getState().accept(input.planReview);
  const conversation = useConversationStore.getState();
  if (conversation.activeSessionId !== input.sessionId) {
    conversation.activateSession(input.sessionId);
  }
  conversation.hydrateSessionSnapshot(input.sessionId, input.messages, input.branchState);
  if (input.applyTrace) {
    const workflow = useWorkflowStore.getState();
    if (workflow.activeSessionId !== input.sessionId) {
      workflow.activateSession(input.sessionId);
    }
    workflow.setSessionTracePresentation(input.sessionId, input.tracePresentation ?? null);
  }
}

export function activateSessionStores(sessionId: string | null): void {
  useConversationStore.getState().activateSession(sessionId);
  useWorkflowStore.getState().activateSession(sessionId);
  useCaptureStore.getState().activateSession(sessionId);
  useSessionStore.getState().activateSession(sessionId);
}

export function switchSessionStores(options: {
  previousSessionId?: string | null;
  nextSessionId?: string | null;
}): void {
  const { previousSessionId, nextSessionId = null } = options;
  if (previousSessionId && previousSessionId !== nextSessionId) {
    if (useConversationStore.getState().activeSessionId === null) {
      useConversationStore.setState({ activeSessionId: previousSessionId });
    }
    if (useWorkflowStore.getState().activeSessionId === null) {
      useWorkflowStore.setState({ activeSessionId: previousSessionId });
    }
    if (useCaptureStore.getState().activeSessionId === null) {
      useCaptureStore.setState({ activeSessionId: previousSessionId });
    }
    if (useSessionStore.getState().activeSessionId === null) {
      useSessionStore.setState({ activeSessionId: previousSessionId });
    }
  }
  activateSessionStores(nextSessionId);
  useConversationStore.setState({ surfaceSessionId: null });
  useComposerSessionContextStore.getState().resetForSessionSwitch();
}

export function forgetSessionStores(sessionId: string): void {
  if (!sessionId) return;
  useConversationStore.getState().removeSession(sessionId);
  useWorkflowStore.getState().removeSession(sessionId);
  useCaptureStore.getState().removeSession(sessionId);
  useSessionStore.getState().removeSession(sessionId);
}
