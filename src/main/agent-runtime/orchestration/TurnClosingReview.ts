import { AppError } from '@shared/errors/appError';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { createClosingReviewGate, type ClosingReviewGate } from './ClosingReviewGate';
import { requestClosingReview, runClosingReviewCycle } from './ClosingReviewRuntime';
import { withFrozenReviewRoute } from './ReviewRoutes';
import type { ClosingReviewSubject } from './ClosingReviewMaterials';
import type { AgentTurnRun } from './AgentTurnRunner';

/** What the closing review reads of this run, read lazily so it sees the turn as it stands at each declaration. */
function closingReviewSubject(
  run: AgentTurnRun,
  approved: NonNullable<AgentTurnRun['preparedRuntime']['approvedExecution']>,
): ClosingReviewSubject {
  const { input, preparedRuntime, turnHandle, executionScopeId } = run;
  return {
    sessionId: executionScopeId,
    turnStartedAt: turnHandle.startedAt,
    approved,
    userMessages: input.options?.reviewUserMessages ?? [],
    effectivePlan: preparedRuntime.effectivePlan,
    messages: () => run.slot?.agent.messages ?? [],
    capture: () => turnHandle.captureControl?.readiness() ?? 'none',
    restoreFailure: () => turnHandle.captureControl?.restorationBlock ?? null,
    budget: () => {
      const { policyBudget, providerLoopBudget } = turnHandle;
      const wallMsLeft = policyBudget.maxWallTimeMs - (Date.now() - policyBudget.wallStartedAt);
      return {
        providerRequestsLeft: providerLoopBudget?.remaining ?? null,
        providerRequestLimit: providerLoopBudget?.limit ?? null,
        toolCalls: policyBudget.toolCalls,
        maxToolCalls: policyBudget.maxToolCalls < Number.MAX_SAFE_INTEGER ? policyBudget.maxToolCalls : null,
        wallMsLeft: Number.isFinite(wallMsLeft) && wallMsLeft < Number.MAX_SAFE_INTEGER ? wallMsLeft : null,
      };
    },
  };
}

/**
 * The closing review of an approved execution's own turn: delegated children declare their own results and are not
 * gated. The route was frozen at preparation; each review leases its credential for that request alone.
 */
export function createTurnClosingReview(run: AgentTurnRun): ClosingReviewGate | null {
  const { input, preparedRuntime, requestPlan, turnHandle, executionScopeId } = run;
  const approved = preparedRuntime.approvedExecution;
  if (!approved || preparedRuntime.effectivePlan.delegationCapsule) return null;
  const route = preparedRuntime.closingReview;
  if (!route) throw new AppError('TURN_NOT_PREPARED', 'an approved execution was prepared without its closing review.');
  const generation = turnHandle.generation;
  const subject = closingReviewSubject(run, approved);
  return createClosingReviewGate({
    subject,
    route,
    isCurrent: () => turnHandle.isLive(generation) && !turnHandle.isAborted && turnHandle.pendingHandoff === null,
    assertExecutionCurrent: () => assertApprovedExecutionCurrent(executionScopeId, input.agentId, approved.offer),
    runReview: ({ agreement, materials, signal }) =>
      runClosingReviewCycle({
        signal,
        wallMsLeft: () => subject.budget().wallMsLeft,
        attempt: () =>
          withFrozenReviewRoute(
            route,
            { providerId: requestPlan.providerId, credentialHandle: preparedRuntime.credentialHandle },
            (reason) => new AppError('CLOSING_REVIEW_ROUTE_UNAVAILABLE', reason),
            (ready, credentialHandle) =>
              requestClosingReview({
                sessionId: executionScopeId,
                route: ready,
                credentialHandle,
                agreement: agreement.content,
                materials: materials.content,
                refs: materials.refs,
                signal,
              }),
          ),
      }),
  });
}
