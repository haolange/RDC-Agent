import { AppError } from '@shared/errors/appError';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { parseGpuNativeResult, gpuFaultCode, type GpuNativeEnvelope } from './GpuNativeProtocol';
import { parseGpuProcessIdentity, type GpuProcessIdentity } from './GpuProcessIdentity';
import { assertGpuContextLeaseOwnership, registerGpuFault } from './GpuRuntimeContextRegistry';
import { validateGpuSwitchSnapshot } from './GpuSwitchSnapshot';
import type { SessionScope } from '@shared/types/session';
import type { GpuTurnBinding } from './GpuTurnBindings';

/**
 * Close a replay and file whose native success payloads do not carry a context identity. The lease stays in place
 * until both closes are confirmed, so any failure on the way quarantines the live lease; `onClosed` releases it only
 * after the daemon reports neither the replay nor the file.
 */
export async function closeOwnedRemoteCapture(input: {
  scope: SessionScope;
  contextId: string;
  replaySessionId: string;
  captureFileId: string;
  binding: GpuTurnBinding;
  signal?: AbortSignal;
  onClosed: () => void;
  onUnconfirmed: () => void;
}): Promise<void> {
  const { scope, contextId, replaySessionId, captureFileId, binding, signal } = input;
  const lease = assertGpuContextLeaseOwnership({ ...scope, contextId });
  if (
    !lease ||
    lease.runtimeContext.replaySessionId !== replaySessionId ||
    lease.runtimeContext.captureFileId !== captureFileId
  ) {
    throw new AppError('GPU_SWITCH_IDENTITY_INVALID', 'the owning replay lease does not match.');
  }
  const assertLease = () => {
    const current = assertGpuContextLeaseOwnership({ ...scope, contextId });
    if (
      !current ||
      current.version !== lease.version ||
      current.runtimeContext.replaySessionId !== replaySessionId ||
      current.runtimeContext.captureFileId !== captureFileId
    )
      throw new AppError('GPU_SWITCH_BINDING_CHANGED', 'the owning replay lease changed.');
  };
  // The native call in flight when a close step fails is the cause the quarantine records.
  let current = { operation: 'session.get_context', args: {} as Record<string, unknown> };
  const fault = (error: unknown, reason: string) => {
    registerGpuFault({
      sessionId: scope.sessionId,
      expectedVersion: lease.version,
      operation: current.operation,
      nativeArgs: current.args,
      cause: signal?.aborted ? 'GPU_OPERATION_CANCELLED' : gpuFaultCode(error),
      reason,
    });
    input.onUnconfirmed();
  };
  const invoke = async (operation: string, args: Record<string, unknown>): Promise<GpuNativeEnvelope> => {
    current = { operation, args };
    signal?.throwIfAborted();
    const result = await gpuCliInvokerService.executeCLI(
      'call',
      [operation, '--args-json', JSON.stringify(args), '--daemon-context', contextId],
      { contextId, abortSignal: signal, settings: binding.cli },
    );
    signal?.throwIfAborted();
    const payload = parseGpuNativeResult(result, undefined, operation);
    if (payload.data.context_id !== undefined && payload.data.context_id !== contextId) {
      throw new AppError('GPU_CONTEXT_MISMATCH', 'native response belongs to another context.');
    }
    return payload;
  };
  const readContext = async () => {
    const payload = await invoke('session.get_context', {});
    if (payload.data.context_id !== contextId)
      throw new AppError('GPU_CONTEXT_MISMATCH', 'context observation is not owned.');
    return payload;
  };
  const checkClosedState = (payload: GpuNativeEnvelope, expectedCapture: string, process: GpuProcessIdentity) => {
    const runtime = payload.data.runtime as Record<string, unknown> | undefined;
    const sessions = payload.data.sessions;
    const observedProcess = parseGpuProcessIdentity(
      (payload.meta as Record<string, unknown> | undefined)?.process_identity,
    );
    if (
      JSON.stringify(observedProcess) !== JSON.stringify(process) ||
      (payload.data.process_identity &&
        JSON.stringify(parseGpuProcessIdentity(payload.data.process_identity)) !== JSON.stringify(process)) ||
      payload.data.current_session_id !== '' ||
      runtime?.session_id !== '' ||
      runtime.capture_file_id !== expectedCapture ||
      !Array.isArray(sessions) ||
      sessions.some(
        (value) =>
          value && typeof value === 'object' && (value as Record<string, unknown>).session_id === replaySessionId,
      )
    ) {
      throw new AppError('GPU_CAPTURE_CLOSE_UNCONFIRMED', 'native context, process, or closed state does not match.');
    }
  };

  let snapshot;
  try {
    snapshot = validateGpuSwitchSnapshot(await readContext(), lease);
    assertLease();
  } catch (error) {
    fault(error, 'The existing replay identity could not be verified before switching.');
    throw error;
  }
  if (snapshot.replacementCount)
    throw new AppError('GPU_SWITCH_REPLACEMENTS_ACTIVE', 'restore active replacements before changing capture.');
  try {
    await invoke('capture.close_replay', { session_id: replaySessionId });
    checkClosedState(await readContext(), captureFileId, snapshot.processIdentity);
    assertLease();
    await invoke('capture.close_file', { capture_file_id: captureFileId });
    checkClosedState(await readContext(), '', snapshot.processIdentity);
    assertLease();
  } catch (error) {
    fault(error, 'The previous capture close could not be verified; close the owning context before continuing.');
    throw error;
  }
  input.onClosed();
}
