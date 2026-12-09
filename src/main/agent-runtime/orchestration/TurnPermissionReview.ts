import {
  executePermissionReview,
  permissionReviewAuthority,
  PermissionReviewError,
  type PermissionReviewer,
} from '../permissions/PermissionReviewRuntime';
import { TurnAdmission } from '../permissions/PermissionAdmission';
import { withFrozenReviewRoute } from './ReviewRoutes';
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
    captureScope: approvedExecution?.investigation?.captureScope ?? null,
    captureReadiness: () => turnHandle.captureControl?.readiness() ?? null,
  });
  const reviewPermission: PermissionReviewer = async (action, signal) => {
    signal?.throwIfAborted();
    const delegated = !!effectivePlan.delegationCapsule;
    const userMessages = delegated ? [] : (input.options?.reviewUserMessages?.() ?? []);
    const authority = permissionReviewAuthority({ userMessages, delegated });
    return withFrozenReviewRoute(
      await preparedRuntime.permissionReview(signal),
      { providerId: requestPlan.providerId, credentialHandle: preparedRuntime.credentialHandle },
      (reason) => new PermissionReviewError('PERMISSION_REVIEW_ROUTE_UNAVAILABLE', reason),
      (route, credentialHandle) =>
        executePermissionReview({
          sessionId: executionScopeId,
          plan: route.requestPlan,
          credentialHandle,
          reasoning: route.reasoning,
          authority,
          action,
          signal,
        }),
    );
  };
  return { admission, reviewPermission };
}
