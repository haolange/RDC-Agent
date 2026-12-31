import { AppError } from '@shared/errors/appError';
import { toolFailure } from '../runtime/toolFailure';
import { assertGpuContextLeaseOwnership, registerGpuFault, type GpuContextLease } from './GpuRuntimeContextRegistry';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import {
  modelVisibleGpuFailureDetails,
  parseGpuNativeResult,
  gpuFaultCode,
  GpuNativeFailure,
  type GpuNativeEnvelope,
} from './GpuNativeProtocol';
import { runGpuOperation } from './GpuOperationCoordinator';
import { gpuDigest, type GpuOperationDefinition } from './GpuOperationCatalog';
import { gpuInvocationRecord } from './GpuInvocationRecord';
import { parseGpuProcessIdentity } from './GpuProcessIdentity';
import { positionOnlyFailureAnswered, gpuFailureQuarantines, type GpuCallPhase } from './gpuQuarantineDecision';
import { servedByToolsWorker } from './gpuWorkers';
import type { GpuOutputFiles } from './gpuOutputFiles';
import type { AgentToolResult } from '../agent-runtime/agent/AgentTool';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { GpuCancellation, GpuOperationFrame } from './GpuOperationWatcher';

/** Who runs a catalog operation, on which replay, and how its effects are settled. */
export interface GpuCallScope {
  sessionId: string;
  projectId: string;
  /** The session whose replay binding the UI observes: the root of a delegated lease. */
  observedSessionId: string;
  lease: GpuContextLease;
  replaySessionId: string;
  frozenCaptureId: string | undefined;
  definitionsFingerprint: string;
  cli: GpuCliInvokerSettings;
  toolCallId: string;
  signal: AbortSignal | undefined;
  /** A read-only observation returns the replay to its entry event and records no UI observation. */
  readOnly: boolean;
}

/** The authorized operation, its main-resolved arguments and the staging of its declared outputs. */
export interface GpuAdmittedCall {
  operation: string;
  definition: GpuOperationDefinition;
  args: Record<string, unknown>;
  outputs: GpuOutputFiles;
}

type ReplayState = { process: ReturnType<typeof parseGpuProcessIdentity>; replacements: string };
type PreservationBasis = 'pure-read' | 'operation-not-run' | 'result-proven' | 'native-proof' | 'position-verified';
type Preservation = { retained: boolean; basis?: PreservationBasis };
type EntryState = 'entry' | 'moved' | 'changed';

/**
 * GPU Tool restores the event after these frame analyses but publishes no restoration claim for them, so main proves it
 * by reading the event, process and replacements again.
 */
const UNCLAIMED_RESTORATIONS: ReadonlySet<string> = new Set([
  'graph.get_render_graph',
  'graph.get_resource_versions',
  'graph.trace_provenance',
  'graph.diff_captures',
  'shader.get_fingerprint',
]);
const POSITION_EFFECTS: ReadonlySet<string> = new Set(['replay_position', 'replay_position_temporary']);

/** A constant-buffer read whose contents can exceed the captured stdout while the replay stays verifiable. */
function isTruncatedBufferCandidate(admitted: GpuAdmittedCall): boolean {
  const { operation, args, definition } = admitted;
  return (
    operation === 'pipeline.get_constant_buffers' &&
    args.include_contents === true &&
    definition.effects.length === 1 &&
    definition.effects[0] === 'replay_position'
  );
}

/** Why the lease is quarantined; a cancelled operation names what GPU Tool's cancel receipt said. */
function uncertainOutcomeReason(
  signal: AbortSignal | undefined,
  cancellation: GpuCancellation | undefined,
  error: unknown,
): string {
  const recover = 'inspect and recover through the capture lifecycle before further execution.';
  // A stuck or lost worker keeps the stack dump GPU Tool wrote before stopping it.
  const stack = error instanceof GpuNativeFailure ? error.processFailure?.stack_log?.path : undefined;
  if (!signal?.aborted)
    return `Native operation outcome is uncertain${stack ? ` (worker stack log: ${stack})` : ''}; ${recover}`;
  const exit = cancellation?.status === 'settled' ? cancellation.workerExit : undefined;
  const receipt = !cancellation
    ? 'no cancel receipt'
    : cancellation.status === 'unconfirmed'
      ? `cancel receipt unavailable: ${cancellation.reason}`
      : `GPU Tool ${cancellation.outcome}${exit ? `; worker ${exit.exitConfirmed ? 'exit confirmed' : 'exit unconfirmed'}` : ''}`;
  return `Native operation was cancelled (${receipt}); ${recover}`;
}

/** The main-qualified failure the model and UI receive: native details apart from what main verified. */
function qualifiedNativeFailure(
  error: GpuNativeFailure,
  input: {
    operation: string;
    preservation: Preservation;
    replayIdentity: Record<string, unknown>;
    provenance: ReturnType<typeof gpuProvenance>;
    invocation: ReturnType<typeof gpuInvocationRecord> | undefined;
  },
): AgentToolResult {
  const { retained, basis } = input.preservation;
  const proof: Record<string, unknown> = {};
  if (retained) {
    if (error.effectsNotAttempted) Object.assign(proof, { effects_attempted: false, context_preserved: true });
    const restored = error.screenshotTargetRestoration ?? error.inspectionRestoration;
    if (restored) Object.assign(proof, { replay_state_restored: true, restored_event_id: restored.eventId });
  }
  const nativeDetails = error.nativeError.details && modelVisibleGpuFailureDetails(error.nativeError.details);
  const details = {
    ok: false,
    source: 'main-qualified-native-failure',
    operation: input.operation,
    exitCode: error.nativeError.exitCode,
    nativeFailure: {
      code: error.nativeError.code,
      category: error.nativeError.category,
      resultKind: error.resultKind,
      message: error.message,
      proof,
      ...(nativeDetails
        ? { details: nativeDetails.value, ...(nativeDetails.redacted ? { detailsRedacted: true } : {}) }
        : {}),
    },
    mainValidation: {
      preservationVerified: retained,
      leaseState: retained ? 'retained' : 'quarantined',
      ...(basis && basis !== 'native-proof' ? { basis } : {}),
    },
    gpuExecutionIdentity: input.replayIdentity,
    invocation: input.invocation,
  };
  return toolFailure('GPU_NATIVE_FAILURE', JSON.stringify(details), { ...details, gpuProvenance: input.provenance });
}

/** Record, for the UI observing the owning session, where the operation left the replay. */
async function recordObservation(scope: GpuCallScope, operation: string): Promise<void> {
  const { gpuSessionService } = await import('./GpuSessionService');
  await gpuSessionService.observeAgentOperation(
    { sessionId: scope.observedSessionId, projectId: scope.projectId },
    operation,
    scope.toolCallId,
    scope.cli,
    true,
  );
}

/**
 * One catalog operation on the owning replay. The caller admits it, then runs it step by step; the replay reads,
 * the identity checks and the qualification of a failure are the same for every caller.
 */
export class GpuCall {
  private phase: GpuCallPhase = 'preflight';
  private admitted?: GpuAdmittedCall;
  // The receipt `daemon cancel` settled the operation with, when the turn was cancelled while it ran.
  private cancellation?: GpuCancellation;
  private lastInvocation?: ReturnType<typeof gpuInvocationRecord>;
  // Set by readReplayEvent on every replay read.
  private lastReplayState: ReplayState | null = null;
  private originalEvent?: number;
  private originalReplayState: ReplayState | null = null;
  private truncatedBufferRead = false;

  constructor(private readonly scope: GpuCallScope) {}

  /** The operation is authorized; a failure before this point was rejected before anything ran. */
  admit(admitted: GpuAdmittedCall): void {
    this.admitted = admitted;
  }

  /** Every step after admission runs on the admitted call. */
  private call(): GpuAdmittedCall {
    return this.admitted!;
  }

  /** The owning lease, its context and its replay/capture identity are still the ones this call was admitted with. */
  private owns(): boolean {
    const { lease, frozenCaptureId } = this.scope;
    try {
      const current = assertGpuContextLeaseOwnership({
        sessionId: this.scope.sessionId,
        projectId: this.scope.projectId,
      });
      return (
        current?.version === lease.version &&
        current.contextId === lease.contextId &&
        current.runtimeContext.replaySessionId === lease.runtimeContext.replaySessionId &&
        current.runtimeContext.captureFileId === frozenCaptureId
      );
    } catch {
      return false;
    }
  }

  private async execute(
    operation: string,
    args: Record<string, unknown>,
    onProgress?: (frame: GpuOperationFrame) => void,
  ) {
    const { lease, signal, cli } = this.scope;
    return gpuCliInvokerService.executeCLI(
      'call',
      [operation, '--args-json', JSON.stringify(args), '--daemon-context', lease.contextId],
      { abortSignal: signal, contextId: lease.contextId, settings: cli, ...(onProgress ? { onProgress } : {}) },
    );
  }

  private readState(snapshot: GpuNativeEnvelope): ReplayState | null {
    const sessions = snapshot.data.sessions;
    const selected = Array.isArray(sessions)
      ? (sessions.find((item) => item && typeof item === 'object' && item.session_id === this.scope.replaySessionId) as
          Record<string, unknown> | undefined)
      : undefined;
    if (!selected || selected.capture_file_id !== this.scope.frozenCaptureId) return null;
    if (!Array.isArray(selected.shader_replacements)) return null;
    try {
      return {
        process: parseGpuProcessIdentity((snapshot.meta as Record<string, unknown> | undefined)?.process_identity),
        replacements: gpuDigest(selected.shader_replacements),
      };
    } catch {
      // Missing native identity cannot prove restoration.
      return null;
    }
  }

  /** The replay's active event, verified to be this context and replay session; records its process and replacements. */
  async readReplayEvent(): Promise<number> {
    this.lastInvocation = gpuInvocationRecord('session.get_context', {});
    const response = await this.execute('session.get_context', {});
    if (response.cancellation) this.cancellation = response.cancellation;
    const snapshot = parseGpuNativeResult(response, undefined, 'session.get_context');
    const runtime = snapshot.data.runtime as Record<string, unknown> | undefined;
    if (
      snapshot.data.context_id !== this.scope.lease.contextId ||
      snapshot.data.current_session_id !== this.scope.replaySessionId ||
      !Number.isSafeInteger(runtime?.active_event_id) ||
      Number(runtime?.active_event_id) < 0
    ) {
      throw new AppError('GPU_CLI_PROTOCOL', 'cannot verify temporary replay identity and position.');
    }
    this.lastReplayState = this.readState(snapshot);
    return Number(runtime!.active_event_id);
  }

  /** Before an operation that can move the replay, read the event and state it must be shown to return to. */
  async readEntry(): Promise<void> {
    if (!this.call().definition.effects.some((effect) => POSITION_EFFECTS.has(effect))) return;
    this.originalEvent = await this.readReplayEvent();
    this.originalReplayState = this.lastReplayState;
  }

  /** Run the admitted operation and verify that its result, and the lease, still belong to this replay. */
  async native(onProgress?: (frame: GpuOperationFrame) => void): Promise<GpuNativeEnvelope> {
    const admitted = this.call();
    this.lastInvocation = gpuInvocationRecord(admitted.operation, admitted.args);
    this.phase = 'native';
    const result = await this.execute(admitted.operation, admitted.outputs.args, onProgress);
    this.cancellation = result.cancellation;
    this.truncatedBufferRead =
      isTruncatedBufferCandidate(admitted) && result.exitCode === 0 && result.stdoutTruncated === true;
    this.scope.signal?.throwIfAborted();
    const toolsWorker = servedByToolsWorker(admitted.definition);
    const payload = parseGpuNativeResult(result, undefined, admitted.operation, toolsWorker);
    this.phase = 'verifying';
    this.verifyIdentity(payload);
    await this.verifyTemporaryRestoration(payload);
    return payload;
  }

  private verifyIdentity(payload: GpuNativeEnvelope): void {
    const { operation, definition } = this.call();
    const { lease, replaySessionId, frozenCaptureId } = this.scope;
    if (
      payload.result_kind !== operation ||
      (payload.data.context_id !== undefined && payload.data.context_id !== lease.contextId) ||
      (payload.data.session_id !== undefined && payload.data.session_id !== replaySessionId) ||
      (definition.scope === 'capture' && payload.data.capture_file_id !== frozenCaptureId)
    ) {
      throw new AppError('GPU_CLI_PROTOCOL', 'operation or replay identity mismatch; no receipt issued.');
    }
    const after = assertGpuContextLeaseOwnership({ sessionId: this.scope.sessionId, projectId: this.scope.projectId });
    if (!after || after.version !== lease.version || after.contextId !== lease.contextId) {
      throw new AppError(
        'GPU_EXECUTION_DENIED',
        'replay ownership changed during execution; inspect state before retrying.',
      );
    }
  }

  private async verifyTemporaryRestoration(payload: GpuNativeEnvelope): Promise<void> {
    const { definition } = this.call();
    if (!definition.effects.includes('replay_position_temporary') || this.originalEvent === undefined) return;
    const claims = !UNCLAIMED_RESTORATIONS.has(definition.name);
    if (
      (claims &&
        (payload.data.replay_state_restored !== true || payload.data.restored_event_id !== this.originalEvent)) ||
      (claims ? (await this.readReplayEvent()) !== this.originalEvent : (await this.entryState()) !== 'entry')
    ) {
      throw new AppError('GPU_CLI_PROTOCOL', 'temporary replay operation did not prove restoration.');
    }
  }

  private sameReplayState(): boolean {
    const current = this.lastReplayState;
    const original = this.originalReplayState;
    return current !== null && original !== null && gpuDigest(current) === gpuDigest(original);
  }

  private async entryState(): Promise<EntryState> {
    const event = await this.readReplayEvent();
    if (!this.sameReplayState()) return 'changed';
    return event === this.originalEvent ? 'entry' : 'moved';
  }

  private async selectEntryEvent(event: number): Promise<void> {
    const args = { session_id: this.scope.replaySessionId, event_id: event };
    this.lastInvocation = gpuInvocationRecord('event.set_active', args);
    const response = await this.execute('event.set_active', args);
    if (response.cancellation) this.cancellation = response.cancellation;
    const result = parseGpuNativeResult(response, undefined, 'event.set_active');
    if (result.data.active_event_id !== event)
      throw new AppError('GPU_RESTORE_UNCONFIRMED', 'GPU Tool did not confirm the entry event.');
  }

  /** Bring the replay back to its entry event; whether it is there, with the same process and replacements. */
  private async returnToEntry(): Promise<boolean> {
    if (this.originalEvent === undefined || !this.originalReplayState) return false;
    let state = await this.entryState();
    if (state === 'moved') {
      await this.selectEntryEvent(this.originalEvent);
      state = await this.entryState();
    }
    return state === 'entry';
  }

  /** A read-only observation leaves the replay where it found it; anything it cannot show quarantines the lease. */
  async restoreEntry(): Promise<void> {
    if (!this.call().definition.effects.includes('replay_position')) return;
    if (!(await this.returnToEntry()))
      throw new AppError(
        'GPU_RESTORE_UNCONFIRMED',
        'the replay did not return to its entry event with the same process and shader replacements.',
      );
  }

  /** Record where a moving or replacing operation left the replay, for the UI observing the owning session. */
  async observe(): Promise<void> {
    const { definition, operation } = this.call();
    if (!definition.effects.some((effect) => effect === 'replay_position' || effect === 'shader_replacement')) return;
    await recordObservation(this.scope, operation);
  }

  /** The result proves the replay's state; what fails from here is main's own handling of it. */
  settle(): void {
    this.phase = 'settled';
  }

  private async nativeRestorationVerified(native: GpuNativeFailure | null): Promise<boolean> {
    const { definition } = this.call();
    const { lease, replaySessionId } = this.scope;
    const restoration =
      (definition.name === 'export.screenshot' ? native?.screenshotTargetRestoration : null) ??
      native?.inspectionRestoration;
    if (
      !restoration ||
      this.originalEvent === undefined ||
      this.originalEvent <= 0 ||
      restoration.eventId !== this.originalEvent ||
      restoration.contextId !== lease.contextId ||
      restoration.sessionId !== replaySessionId ||
      !this.originalReplayState
    )
      return false;
    try {
      return this.owns() && (await this.entryState()) === 'entry';
    } catch {
      // An unverified restoration remains quarantined.
      return false;
    }
  }

  /**
   * A position-only operation the daemon answered: the replay is back at its entry event, unchanged. A restoration
   * GPU Tool claimed is verified above, and one the replay contradicts is not overridden here.
   */
  private async positionVerified(error: unknown, native: GpuNativeFailure | null): Promise<boolean> {
    const aborted = this.scope.signal?.aborted === true;
    if (native?.inspectionRestoration || native?.screenshotTargetRestoration) return false;
    if (!positionOnlyFailureAnswered({ phase: this.phase, definition: this.call().definition, error, aborted }))
      return false;
    try {
      return this.owns() && (await this.returnToEntry()) && this.owns();
    } catch {
      return false;
    }
  }

  private async truncatedBufferRetained(error: Error): Promise<Preservation> {
    if (!this.truncatedBufferRead || !this.originalReplayState) return { retained: false };
    const { args, operation } = this.call();
    try {
      if (this.scope.readOnly) {
        if (!this.owns() || !(await this.returnToEntry())) return { retained: false };
        error.message += ` Replay verified at event ${this.originalEvent}; select a reflection slot.`;
        return { retained: true, basis: 'native-proof' };
      }
      const event = await this.readReplayEvent();
      if (!this.owns() || !this.sameReplayState() || (event !== this.originalEvent && event !== args.event_id))
        return { retained: false };
      await recordObservation(this.scope, operation);
      if (!this.owns()) return { retained: false };
      error.message += ` Replay verified at event ${event}; select a reflection slot.`;
      return { retained: true, basis: 'native-proof' };
    } catch {
      return { retained: false };
    }
  }

  /**
   * Whether a failed call leaves the owning lease usable, and on what basis: a failure that by its kind cannot have
   * changed the replay, GPU Tool's no-effect proof, a verified restoration of the original event, a position-only
   * operation whose replay is verified back at its entry, or a truncated buffer read whose replay is verified.
   */
  private async qualify(error: unknown): Promise<Preservation> {
    const { definition } = this.call();
    const aborted = this.scope.signal?.aborted === true;
    const phase = this.phase;
    const unchanged = !gpuFailureQuarantines({ phase, definition, error, aborted, cancellation: this.cancellation });
    if (unchanged && this.owns())
      return {
        retained: true,
        basis: phase === 'settled' ? 'result-proven' : phase === 'preflight' ? 'operation-not-run' : 'pure-read',
      };
    if (aborted || !(error instanceof Error)) return { retained: false };
    const native = error instanceof GpuNativeFailure ? error : null;
    if (native?.resultKind === definition.name && native.effectsNotAttempted && this.owns())
      return { retained: true, basis: 'native-proof' };
    if (await this.nativeRestorationVerified(native)) return { retained: true, basis: 'native-proof' };
    if (await this.positionVerified(error, native)) return { retained: true, basis: 'position-verified' };
    return this.truncatedBufferRetained(error);
  }

  /** Qualify an admitted call's failure: quarantine the lease unless proven harmless, and attach what main verified. */
  async fail(error: unknown): Promise<void> {
    if (!this.admitted) return;
    const { operation, args } = this.admitted;
    const { scope } = this;
    // Restoration checks read the replay again; the failure keeps the call that actually failed.
    const failedInvocation = this.lastInvocation;
    const preservation = await this.qualify(error);
    if (!preservation.retained) {
      registerGpuFault({
        sessionId: scope.sessionId,
        expectedVersion: scope.lease.version,
        operation,
        nativeArgs: args,
        cause: scope.signal?.aborted ? 'GPU_OPERATION_CANCELLED' : gpuFaultCode(error),
        reason: uncertainOutcomeReason(scope.signal, this.cancellation, error),
      });
    }
    if (error instanceof GpuNativeFailure)
      error.deliveryResult = qualifiedNativeFailure(error, {
        operation,
        preservation,
        replayIdentity: gpuExecutionIdentity(scope),
        provenance: gpuProvenance(scope),
        invocation: failedInvocation,
      });
  }

  close(): void {
    this.admitted?.outputs.close();
  }
}

/** The product session, context, replay and capture an operation's result belongs to. */
export function gpuExecutionIdentity(scope: GpuCallScope) {
  return {
    productSessionId: scope.sessionId,
    contextId: scope.lease.contextId,
    replaySessionId: scope.replaySessionId,
    captureFileId: scope.frozenCaptureId,
  };
}

/**
 * What a result was produced from and under: recorded in result details, outside what the model reads, so the session
 * record alone ties an answer to its capture bytes, replay device and catalog.
 */
export function gpuProvenance(scope: GpuCallScope) {
  const { captureSha256, captureFileName, backend, deviceId } = scope.lease.runtimeContext;
  return {
    definitionsFingerprint: scope.definitionsFingerprint,
    replayBackend: backend,
    ...(deviceId ? { replayDeviceId: deviceId } : {}),
    ...(captureSha256 ? { captureSha256, captureFileName } : {}),
  };
}

/** Run one catalog operation under the replay's serial lock; a failure of an admitted call is qualified first. */
export function runGpuCall<T>(scope: GpuCallScope, body: (call: GpuCall) => Promise<T>): Promise<T> {
  return runGpuOperation(scope.lease.contextId, async () => {
    scope.signal?.throwIfAborted();
    const queued = assertGpuContextLeaseOwnership({ sessionId: scope.sessionId, projectId: scope.projectId });
    if (!queued || queued.version !== scope.lease.version || queued.contextId !== scope.lease.contextId) {
      throw new AppError('GPU_EXECUTION_DENIED', 'binding changed while queued.');
    }
    const call = new GpuCall(scope);
    try {
      return await body(call);
    } catch (error) {
      await call.fail(error);
      throw error;
    } finally {
      call.close();
    }
  });
}
