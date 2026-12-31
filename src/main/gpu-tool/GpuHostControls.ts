import { allowsNativeGpuExecution } from '@shared/constants/toolAccess';
import { delegatedArtifactOwner } from '../sessions/artifacts/DelegatedArtifactAccess';
import { sessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { ownsGpuInteractionLock } from './GpuOperationCoordinator';
import { replayIncarnation } from './GpuTurnBindings';
import {
  assertGpuContextLeaseOwnership,
  getGpuContextLease,
  listGpuContextLeaseSessionIds,
} from './GpuRuntimeContextRegistry';
import type { ToolExecutionContext } from '../agent-runtime/agent/AgentTool';

export interface GpuHostControlScope {
  sessionId: string;
  projectId: string;
  contextId: string;
  leaseVersion: number;
}

/**
 * Whether this turn exclusively holds the owning replay through its lease and turn lock. A delegated lease holds it
 * through the root session's lock, taken by the parent turn that granted the lease and waits for it.
 */
export function readReplayIsolation(scope: GpuHostControlScope, context?: ToolExecutionContext) {
  const unavailable = { available: false as const, reason: 'protected_owning_general_turn_not_verified' };
  const identity = context?.gpuBinding?.identity;
  if (
    !context ||
    !allowsNativeGpuExecution(context) ||
    context.excludeGpuLeaseTools ||
    !context.turnId ||
    !context.gpuBinding?.cli.enabled ||
    identity?.ownerSessionId !== scope.sessionId ||
    identity.contextId !== scope.contextId ||
    identity.version !== scope.leaseVersion ||
    !ownsGpuInteractionLock(replayIncarnation(identity).sessionId, identity.ownerTurnId ?? context.turnId)
  )
    return unavailable;
  const lease = assertGpuContextLeaseOwnership(scope);
  if (
    !lease ||
    lease.version !== scope.leaseVersion ||
    !lease.runtimeContext.captureFileId ||
    !lease.runtimeContext.replaySessionId ||
    lease.runtimeContext.captureFileId !== identity.runtimeContext?.captureFileId ||
    lease.runtimeContext.replaySessionId !== identity.runtimeContext.replaySessionId
  )
    return unavailable;
  if (
    listGpuContextLeaseSessionIds().some(
      (id) =>
        id !== scope.sessionId && id !== lease.delegatedFrom && getGpuContextLease(id)?.contextId === scope.contextId,
    )
  )
    return unavailable;
  return {
    available: true as const,
    source: 'main-owned-lease-and-turn-lock' as const,
    scope: 'gpu-agent-context' as const,
    exclusive: true as const,
    sessionId: scope.sessionId,
    projectId: scope.projectId,
    turnId: context.turnId,
    contextId: scope.contextId,
    leaseVersion: scope.leaseVersion,
    replaySessionId: lease.runtimeContext.replaySessionId,
    captureFileId: lease.runtimeContext.captureFileId,
    nativeBatchLock: false,
    excludesExternalProcesses: false,
  };
}

/** Exposes controls, not private CLI configuration or a future execution guarantee. */
export function readGpuHostControls(scope: GpuHostControlScope, context?: ToolExecutionContext) {
  const measuredAt = Date.now();
  if (context && (context.projectId !== scope.projectId || context.sessionId !== scope.sessionId)) {
    return { measuredAt, available: false, reason: 'execution_scope_mismatch' };
  }
  let artifactCapacity;
  try {
    artifactCapacity = {
      available: true as const,
      scope: 'session-artifacts' as const,
      // A delegated child's artifacts are written to the session that owns the delegation.
      ...sessionArtifactResolver.getQuotaCapacity(delegatedArtifactOwner(scope.sessionId) ?? scope.sessionId),
    };
  } catch {
    artifactCapacity = { available: false as const, reason: 'session_artifact_capacity_unavailable' };
  }
  const binding = context?.gpuBinding;
  const identity = binding?.identity;
  const matched =
    identity?.ownerSessionId === scope.sessionId &&
    identity.contextId === scope.contextId &&
    identity.version === scope.leaseVersion;
  const noProgressTimeoutMs = matched && binding?.cli.enabled ? binding.cli.noProgressTimeoutMs : undefined;
  // Patience, not a deadline: each GPU operation may run as long as it keeps reporting progress; one that stays silent
  // this long is judged stuck, its worker is stopped and the owning context is quarantined.
  const operationBudget =
    typeof noProgressTimeoutMs === 'number' && Number.isSafeInteger(noProgressTimeoutMs) && noProgressTimeoutMs > 0
      ? {
          available: true as const,
          source: 'frozen-turn-cli' as const,
          rule: 'no-progress' as const,
          noProgressTimeoutMs,
          scope: 'each-gpu-operation' as const,
          wholeOperationDeadline: false,
          postOperationObservationMayInvokeCli: true,
          stuckOutcome: 'worker-stopped-and-owning-context-quarantined' as const,
        }
      : { available: false as const, reason: 'matching_frozen_cli_binding_unavailable' };
  const replayIsolation = readReplayIsolation(scope, context);
  const available = artifactCapacity.available || operationBudget.available || replayIsolation.available;
  return {
    measuredAt,
    available,
    ...(!available ? { reason: 'host_controls_unavailable' } : {}),
    artifactCapacity,
    operationBudget,
    replayIsolation,
  };
}
