import { AppError } from '@shared/errors/appError';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { appPathService } from '../../runtime/AppPathService';
import { agentManifestService } from '../../settings/agent-manifests/AgentManifestService';
import { agentRuntimeConfigService } from '../../settings/agent-manifests/AgentRuntimeConfigService';
import { createClosingReviewGate, type ClosingReviewGate } from './ClosingReviewGate';
import { requestClosingReview, runClosingReviewCycle } from './ClosingReviewRuntime';
import { withFrozenReviewRoute } from './ReviewRoutes';
import {
  STOP_STANDARD_SKILL_ID,
  stopStandardSection,
  writesOnlyReports,
  type ClosingReviewSubject,
} from './ClosingReviewMaterials';
import { collectCompletionGaps } from './TurnCompletionChecklist';
import type { AgentTurnRun } from './AgentTurnRunner';

/** The stop standard of the investigation method this execution preloaded, read once as the turn starts. */
function readStopStandard(run: AgentTurnRun, approved: ClosingReviewSubject['approved']): string | null {
  if (!approved.offer.requiredSkillIds.includes(STOP_STANDARD_SKILL_ID)) return null;
  const method = agentRuntimeConfigService.loadSkill(
    STOP_STANDARD_SKILL_ID,
    run.input.projectRootPath ?? undefined,
    run.input.agentId,
  );
  if (!method)
    throw new AppError('CLOSING_REVIEW_MATERIALS_UNAVAILABLE', `${STOP_STANDARD_SKILL_ID} is not configured.`);
  return stopStandardSection(method.instructions);
}

/** The delegates this run may call that only compose reports, read once as the turn starts. */
function readReportProfiles(run: AgentTurnRun): ReadonlySet<string> {
  const delegates = new Set(run.preparedRuntime.effectivePlan.profileDelegates);
  const profiles = agentManifestService.getEffectiveProfiles(
    appPathService.getRuntimePaths(),
    run.input.projectRootPath ?? undefined,
  );
  return new Set(
    profiles
      .filter((profile) => profile.enabled && delegates.has(profile.id) && writesOnlyReports(profile))
      .map((profile) => profile.id),
  );
}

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
    userMessages: () => input.options?.reviewUserMessages?.() ?? [],
    previewCompletedGaps: (declaration) =>
      collectCompletionGaps({
        sessionId: executionScopeId,
        turnHandle,
        declaration: { ...declaration, disposition: 'completed' },
        preview: true,
      }),
    stopStandard: readStopStandard(run, approved),
    reportProfiles: readReportProfiles(run),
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
  const loadRoute = preparedRuntime.closingReview;
  if (!loadRoute)
    throw new AppError('TURN_NOT_PREPARED', 'an approved execution was prepared without its closing review.');
  const generation = turnHandle.generation;
  const subject = closingReviewSubject(run, approved);
  return createClosingReviewGate({
    subject,
    loadRoute,
    isCurrent: () => turnHandle.isLive(generation) && !turnHandle.isAborted && turnHandle.pendingHandoff === null,
    assertExecutionCurrent: () => assertApprovedExecutionCurrent(executionScopeId, input.agentId, approved.offer),
    runReview: ({ route, agreement, materials, correction: carried, signal }) =>
      runClosingReviewCycle({
        signal,
        ...(carried ? { correction: carried } : {}),
        wallMsLeft: () => subject.budget().wallMsLeft,
        attempt: (correction) =>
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
                ...(correction ? { correction } : {}),
                signal,
              }),
          ),
      }),
  });
}
