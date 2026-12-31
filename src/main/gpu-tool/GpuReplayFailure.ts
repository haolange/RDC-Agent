import { AppError } from '@shared/errors/appError';
import { gpuFaultCode, GpuNativeFailure } from './GpuNativeProtocol';
import { getGpuContextLease, registerGpuFault, type GpuContextLease } from './GpuRuntimeContextRegistry';
import type { GpuRuntimeContext, SessionScope } from '@shared/types/session';

/** Freeze only the lease that owns this particular replay before an asynchronous observation. */
export function replayObservationLease(scope: SessionScope, owner: GpuRuntimeContext): GpuContextLease | null {
  const lease = getGpuContextLease(scope.sessionId);
  if (
    !lease ||
    lease.ownerSessionId !== scope.sessionId ||
    lease.ownerProjectId !== scope.projectId ||
    lease.contextId !== owner.contextId ||
    lease.runtimeContext.replaySessionId !== owner.replaySessionId ||
    lease.runtimeContext.captureFileId !== owner.captureFileId ||
    lease.runtimeContext.ownerLeaseId !== owner.ownerLeaseId
  )
    return null;
  return lease;
}

/** Failures whose native outcome is unknown even though no canonical GPU Tool error describes them. */
const UNKNOWN_OUTCOME_CODES = new Set([
  'GPU_CLI_PROTOCOL',
  'GPU_CLI_FAILED',
  'GPU_CLI_OUTPUT_TRUNCATED',
  'GPU_DAEMON_UNRESPONSIVE',
]);

/**
 * A read or observation of the owning replay that failed without proof that nothing was attempted (GPU Tool's
 * `effects_attempted:false` / `context_preserved:true`) leaves the replay uncertain: every such native failure and
 * every CLI protocol failure is registered as a fault of the lease, and the caller offers close/recover instead of a
 * retry. Anything else (an Agent-side validation of a result) is the caller's own failure.
 */
export function registerGpuReplayFailure(
  lease: GpuContextLease | null,
  error: unknown,
  operation: string,
  nativeArgs: unknown,
) {
  const uncertain =
    error instanceof GpuNativeFailure
      ? !error.effectsNotAttempted
      : error instanceof AppError && UNKNOWN_OUTCOME_CODES.has(error.code);
  if (!uncertain) return null;
  const cause = gpuFaultCode(error);
  if (lease)
    registerGpuFault({
      sessionId: lease.ownerSessionId,
      expectedVersion: lease.version,
      operation,
      nativeArgs,
      cause,
      reason: 'Native replay state is uncertain; close or recover this capture before further execution.',
    });
  return { code: cause, message: String(error), retry: 'close' as const };
}
