import { AppError } from '@shared/errors/appError';
import type { InvestigationPlanContract } from './investigationPlanContract';
import type { ExecutionOffer } from './executionOffer';

/** A Mission handoff requires the investigation mission recorded in its frozen plan. */
export function approvedInvestigationContract(
  offer: ExecutionOffer,
  contract: InvestigationPlanContract | null,
): InvestigationPlanContract | null {
  const mission = ['debugger', 'analyzer', 'optimizer'].includes(offer.sourceAgentId) ? offer.sourceAgentId : null;
  if (mission && (!contract || contract.mission !== mission)) {
    throw new AppError(
      'APPROVED_PLAN_REVIEW_REQUIRED',
      'the historical Mission plan lacks a matching execution contract; return to the Mission and approve a current plan.',
    );
  }
  return contract;
}
