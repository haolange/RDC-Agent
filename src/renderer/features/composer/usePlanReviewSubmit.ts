import { useCallback } from 'react';
import { AppError } from '@shared/errors/appError';
import { isCurrentPlanReview, usePlanReviewStore } from '../../stores/planReviewStore';
import { useElectronApi } from '../../hooks/useElectronApi';
import { useProjectStore } from '../../stores/projectStore';
import { useConversationStore } from '../../stores/conversationStore';
import { acceptSessionSnapshot, getSessionView, useSessionRecordStore } from '../../stores/sessionRecordStore';
import { useComposerTurnControls } from './ComposerTurnControlsContext';
import { flushSessionModelSaves } from './sessionModelOverride';
import type { PlanPanelRequest } from './planReviewRequestModel';
import type { ComposerSendOutcome, HandoffSendPayload } from './composerHandoffSend';
import type { ConversationAnswerPlanReviewRequest, PlanReviewDecision } from '@shared/types/planReview';

import type { ConversationTurnResult } from '@shared/types/conversation';

export interface PlanReviewContinuation {
  send: (payload: HandoffSendPayload) => Promise<ComposerSendOutcome | undefined>;
  prefill: (prompt: string) => void;
  started: (turn: ConversationTurnResult) => Promise<void>;
  replayDeviceId?: string;
}

export const usePlanReviewSubmit = (continuation: PlanReviewContinuation) => {
  const api = useElectronApi();
  const { getTurnControls } = useComposerTurnControls();
  return useCallback(
    async (request: PlanPanelRequest, decision: PlanReviewDecision): Promise<void> => {
      if (!api) throw new Error('Conversation API is not available.');
      const { replayDeviceId } = continuation;
      const answerReview = async (answer: Parameters<typeof api.conversation.answerPlanReview>[0]) => {
        try {
          const result = await api.conversation.answerPlanReview(answer);
          usePlanReviewStore.getState().accept(result.planReview);
          if (result.decision === 'approve') {
            acceptSessionSnapshot(result.session);
            if (result.execution) await continuation.started(result.execution);
          }
          return result;
        } catch (error) {
          // A lost response can follow a durable decision. Read authority once without replaying the approval.
          const current = await api.conversation.getHistory(request.sessionId).catch(() => null);
          if (current?.planReview) usePlanReviewStore.getState().accept(current.planReview);
          throw error;
        }
      };
      if ('approvedHandoff' in request) {
        await flushSessionModelSaves(request.sessionId);
        if (useProjectStore.getState().currentSessionId !== request.sessionId) return;
        const { planId, revision, planHash } = request.approvedHandoff;
        await answerReview({
          sessionId: request.sessionId,
          replayDeviceId,
          retryPlan: { planId, revision, expectedHash: planHash },
        });
        return;
      }
      const isCurrent = () =>
        useProjectStore.getState().currentSessionId === request.sessionId &&
        isCurrentPlanReview(request, decision.kind);
      let invalidated = !isCurrent();
      if (invalidated) return;
      const invalidate = () => {
        if (!isCurrent()) invalidated = true;
      };
      // Read at each step: a store change can invalidate the request while a call is awaited.
      const live = () => !invalidated && isCurrent();
      const offSession = useProjectStore.subscribe(invalidate);
      const offConversation = useConversationStore.subscribe(invalidate);
      const offReview = usePlanReviewStore.subscribe(invalidate);
      try {
        // Queued model and control edits land first, so the approval is based on the newest record.
        await flushSessionModelSaves(request.sessionId);
        if (!live()) return;
        let answer: ConversationAnswerPlanReviewRequest;
        if (decision.kind === 'approve') {
          const view = getSessionView(request.sessionId);
          const base = useSessionRecordStore.getState().records[request.sessionId];
          if (!base) throw new AppError('PLAN_SESSION_NOT_FOUND', request.sessionId);
          answer = {
            sessionId: request.sessionId,
            reviewId: request.reviewId,
            decision,
            expectedPlanHash: request.planReview.hash,
            model: view?.modelOverride ?? null,
            replayDeviceId,
            controls: { ...getTurnControls() },
            baseRevision: base.revision,
          };
        } else {
          answer = { sessionId: request.sessionId, reviewId: request.reviewId, decision };
        }
        const result = await answerReview(answer);
        if (result.decision === 'reject') {
          if (result.replan && live()) {
            await continuation.send({
              sessionId: request.sessionId,
              agentId: result.replan.agentId,
              prompt: result.replan.feedback,
              planReference: { intent: 'revise', ...result.replan.source },
            });
          }
          return;
        }
        if (!result.handoff.send && live()) continuation.prefill(result.handoff.prompt);
      } finally {
        offSession();
        offConversation();
        offReview();
      }
    },
    [api, continuation, getTurnControls],
  );
};
