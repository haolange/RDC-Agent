import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { parseGpuNativeResult, gpuFaultCode, type GpuNativeEnvelope } from './GpuNativeProtocol';
import { runGpuOperation } from './GpuOperationCoordinator';
import { assertGpuContextLeaseOwnership, registerGpuFault } from './GpuRuntimeContextRegistry';
import { validateGpuSwitchSnapshot, type GpuSwitchSnapshot } from './GpuSwitchSnapshot';
import type { SessionScope } from '@shared/types/session';
import type { GpuCaptureComparisonArgs } from './GpuToolInput';
import type { GpuOperationFrame } from './GpuOperationWatcher';
import type { GpuTurnBinding } from './GpuTurnBindings';

const SessionListSchema = z.array(z.looseObject({ session_id: z.string(), capture_file_id: z.string() }));
const CaptureFileSchema = z.looseObject({ capture_file_id: z.string().min(1) });
const ReplaySchema = z.looseObject({ session_id: z.string().min(1) });

type Invoke = (operation: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<GpuNativeEnvelope>;

export interface GpuComparisonOptions {
  signal?: AbortSignal;
  onProgress?: (frame: GpuOperationFrame) => void;
}

/**
 * Open another capture beside the owning local replay in its context, run graph.diff_captures with the owning replay on
 * the left, and close the other one again however the comparison ends. A context that does not come back to exactly the
 * owning replay, event and replacements is quarantined.
 */
export async function compareWithOwnedReplay(
  input: GpuComparisonOptions & {
    scope: SessionScope;
    binding: GpuTurnBinding;
    otherFilePath: string;
    args: GpuCaptureComparisonArgs;
  },
): Promise<Record<string, unknown>> {
  const { scope, binding, signal, onProgress } = input;
  const lease = assertGpuContextLeaseOwnership(scope);
  if (!lease?.runtimeContext.replaySessionId) throw new AppError('GPU_COMPARE_NO_REPLAY');
  // A device's remote handle is consumed by the replay that holds it, so a second one needs a second connection.
  if (lease.runtimeContext.backend !== 'local')
    throw new AppError(
      'GPU_COMPARE_REMOTE_UNSUPPORTED',
      'the live replay runs on a device, whose connection holds one replay; captures are compared on local replay only.',
    );
  const contextId = lease.contextId;
  const invoke: Invoke = async (operation, args, abortSignal) => {
    const result = await gpuCliInvokerService.executeCLI(
      'call',
      [operation, '--args-json', JSON.stringify(args), '--daemon-context', contextId],
      { contextId, abortSignal, settings: binding.cli, onProgress },
    );
    abortSignal?.throwIfAborted();
    // The lifecycle operations carry no context identity; one that is there must be this context's.
    const payload = parseGpuNativeResult(result, undefined, operation);
    if (payload.data.context_id !== undefined && payload.data.context_id !== contextId)
      throw new AppError('GPU_CONTEXT_MISMATCH', 'native response belongs to another context.');
    return payload;
  };
  const observe = async () => {
    const payload = await invoke('session.get_context', {});
    const current = assertGpuContextLeaseOwnership(scope);
    if (current?.version !== lease.version || current.contextId !== contextId)
      throw new AppError('GPU_SWITCH_BINDING_CHANGED', 'the owning replay lease changed.');
    return {
      position: validateGpuSwitchSnapshot(payload, current),
      sessions: SessionListSchema.parse(payload.data.sessions),
    };
  };
  return runGpuOperation(contextId, async () => {
    signal?.throwIfAborted();
    const entry = (await observe()).position;
    if (entry.replacementCount)
      throw new AppError(
        'GPU_COMPARE_REPLACEMENTS_ACTIVE',
        `${entry.replacementCount} shader replacement(s) are active, so a difference would not be the captures' own; revert each with shader.revert_replacement first.`,
      );
    let otherFile: string | undefined;
    try {
      // Not cancellable: an abandoned open would leave a file handle nobody knows the id of.
      const file = await invoke('capture.open_file', { file_path: input.otherFilePath, read_only: true });
      otherFile = CaptureFileSchema.parse(file.data).capture_file_id;
      signal?.throwIfAborted();
      const replay = await invoke('capture.open_replay', { capture_file_id: otherFile, options: {} }, signal);
      const diff = await invoke(
        'graph.diff_captures',
        {
          ...input.args,
          session_id: entry.replaySessionId,
          other_session_id: ReplaySchema.parse(replay.data).session_id,
        },
        signal,
      );
      return diff.data;
    } finally {
      try {
        await closeComparison(invoke, observe, entry, otherFile);
      } catch (error) {
        registerGpuFault({
          sessionId: scope.sessionId,
          expectedVersion: lease.version,
          operation: 'graph.diff_captures',
          nativeArgs: input.args,
          cause: signal?.aborted ? 'GPU_OPERATION_CANCELLED' : gpuFaultCode(error),
          reason: 'The replay could not be verified as it was before the capture comparison.',
        });
        const detail = error instanceof Error ? error.message : String(error);
        throw new AppError('GPU_COMPARE_STATE_UNVERIFIED', detail, { cause: error });
      }
    }
  });
}

/** The other replay is found by its file, so one that a cancelled open still created is closed too. */
async function closeComparison(
  invoke: Invoke,
  observe: () => Promise<{ position: GpuSwitchSnapshot; sessions: z.infer<typeof SessionListSchema> }>,
  entry: GpuSwitchSnapshot,
  otherFile: string | undefined,
): Promise<void> {
  if (otherFile) {
    const listed = await invoke('session.list_sessions', {});
    for (const session of SessionListSchema.parse(listed.data.sessions))
      if (session.capture_file_id === otherFile)
        await invoke('capture.close_replay', { session_id: session.session_id });
    await invoke('capture.close_file', { capture_file_id: otherFile });
    await invoke('session.select_session', { session_id: entry.replaySessionId });
  }
  const { position, sessions } = await observe();
  if (
    sessions.some((session) => session.capture_file_id === otherFile) ||
    position.eventId !== entry.eventId ||
    position.replacementFingerprint !== entry.replacementFingerprint ||
    JSON.stringify(position.processIdentity) !== JSON.stringify(entry.processIdentity)
  )
    throw new AppError('GPU_COMPARE_STATE_UNVERIFIED', 'the owning replay, event or replacements changed.');
}
