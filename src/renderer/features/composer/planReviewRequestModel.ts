import type { PlanReviewContext, RecoverableApprovedHandoff } from '@shared/types/planReview';

export type PendingPlanReviewRequest = PlanReviewContext;
export interface PendingPlanExecution {
  sessionId: string;
  approvedHandoff: RecoverableApprovedHandoff;
  error?: string;
}
export type PlanPanelRequest = PendingPlanReviewRequest | PendingPlanExecution;
export const planReviewRequestKey = (request: PlanPanelRequest): string =>
  'approvedHandoff' in request
    ? JSON.stringify([
        request.sessionId,
        request.approvedHandoff.planId,
        request.approvedHandoff.revision,
        request.approvedHandoff.planHash,
      ])
    : JSON.stringify([request.sessionId, request.reviewId]);
