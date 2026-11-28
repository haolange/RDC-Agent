import { permissionReviewAuthority } from '../permissions/PermissionReviewAuthority';
import { executePermissionReview, type PermissionReviewer } from '../permissions/PermissionReviewRuntime';
import { TurnAdmission } from '../permissions/PermissionAdmission';
import { withPermissionReviewRoute } from '../permissions/PermissionReviewRoute';
import type { AgentTurnRun } from './AgentTurnRunner';

/** Admission owns the host checks. The model sees the pending command and explicit human intent. */
export function createTurnPermissionReview(run: AgentTurnRun): {
  admission: TurnAdmission;
  reviewPermission: PermissionReviewer;
} {
  const { input, preparedRuntime, requestPlan, turnHandle, executionScopeId } = run;
  const { effectivePlan, approvedExecution } = preparedRuntime;
  const admission = new TurnAdmission({
    sessionId: executionScopeId,
    projectId: input.projectId ?? null,
    turnId: turnHandle.turnId,
    agentId: input.agentId,
    accessCeiling: effectivePlan.accessCeiling,
    approved: approvedExecution
      ? { approvedAt: approvedExecution.offer.approvedAt, contract: approvedExecution.investigation }
      : null,
    captureReadiness: () => turnHandle.captureControl?.readiness() ?? null,
  });
  const reviewPermission: PermissionReviewer = (action, signal) =>
    withPermissionReviewRoute(
      preparedRuntime.permissionReview,
      { providerId: requestPlan.providerId, credentialHandle: preparedRuntime.credentialHandle },
      (route, credentialHandle) =>
        executePermissionReview({
          sessionId: executionScopeId,
          plan: route.requestPlan,
          credentialHandle,
          reasoning: route.reasoning,
          authority: permissionReviewAuthority({
            userMessages: input.options?.permissionReviewUserMessages ?? [],
            delegated: !!effectivePlan.delegationCapsule,
          }),
          action,
          signal,
        }),
    );
  return { admission, reviewPermission };
}
