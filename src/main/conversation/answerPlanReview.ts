import { randomUUID } from 'crypto';
import { AppError } from '@shared/errors/appError';
import { agentPlanReviewRequestService as reviews } from '../agent-runtime/interactions/AgentPlanReviewRequestService';
import { sessionRecordStore } from '../sessions/store/sessionStores';
import { conversationService } from './ConversationService';
import type {
  ConversationAnswerPlanReviewRequest,
  ConversationAnswerPlanReviewResult,
  RetryPlanExecutionRequest,
} from '@shared/types/planReview';

function resumeApprovedPlan(
  request: RetryPlanExecutionRequest,
): Extract<ConversationAnswerPlanReviewResult, { decision: 'approve' }> {
  const { sessionId, retryPlan } = request;
  const planReview = reviews.projection(sessionId);
  const offer = planReview.approvedHandoff;
  const session = sessionRecordStore.readSessionSnapshot(sessionId);
  if (
    !session ||
    !offer ||
    offer.planHash !== retryPlan.expectedHash ||
    offer.planId !== retryPlan.planId ||
    offer.revision !== retryPlan.revision
  )
    throw new AppError('PLAN_APPROVAL_CHANGED', 'The approved handoff is no longer pending.');
  return {
    decision: 'approve',
    session,
    planReview,
    handoff: { ...retryPlan, prompt: offer.prompt, send: offer.send, agent: offer.agent },
  };
}

/** Capture the owner before approval releases the plan tool. Only the host dispatches the frozen prompt. */
export async function answerPlanReview(
  request: ConversationAnswerPlanReviewRequest | RetryPlanExecutionRequest,
): Promise<ConversationAnswerPlanReviewResult> {
  const { sessionId } = request;
  const owner = conversationService.activeTurnExit(sessionId);
  const result = 'retryPlan' in request ? resumeApprovedPlan(request) : await reviews.answer(request);
  if (result.decision === 'reject' || !result.handoff.send) return result;
  const { prompt, agent, planId, revision, expectedHash } = result.handoff;
  try {
    if (owner && !(await owner)) throw new AppError('REQUEST_CANCELLED', 'Planning turn did not complete.');
    const execution = await conversationService.sendMessage({
      requestId: randomUUID(),
      sessionId,
      projectId: result.session.record.projectId,
      agentId: agent,
      message: prompt,
      inputSource: 'host',
      replayDeviceId: 'replayDeviceId' in request ? request.replayDeviceId : undefined,
      planReference: { intent: 'execute', sessionId, planId, revision, expectedHash },
    });
    return { ...result, execution, planReview: reviews.projection(sessionId) };
  } catch (error) {
    // The approval is durable. Only a still-unsent offer can be retried.
    const planReview = reviews.projection(sessionId, error instanceof Error ? error.message : String(error));
    if (!planReview.approvedHandoff) throw error;
    return { ...result, planReview };
  }
}
