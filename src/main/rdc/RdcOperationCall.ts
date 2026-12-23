import { AppError } from '@shared/errors/appError';
import { toolFailure } from '../runtime/toolFailure';
import { assertRdcContextLeaseOwnership, registerRdcFault, type RdcContextLease } from './RdcRuntimeContextRegistry';
import { rdcCliInvokerService } from './RdcCliInvokerService';
import {
  modelVisibleRdcFailureDetails,
  parseRdcNativeResult,
  rdcFaultCode,
  RdcNativeFailure,
  type RdcNativeEnvelope,
} from './RdcNativeProtocol';
import { runRdcOperation } from './RdcOperationCoordinator';
import { rdcDigest, type RdcOperationDefinition } from './RdcOperationCatalog';
import { rdcInvocationRecord } from './RdcInvocationRecord';
import { parseRdcProcessIdentity } from './RdcProcessIdentity';
import { positionOnlyFailureAnswered, rdcFailureQuarantines, type RdcCallPhase } from './rdcQuarantineDecision';
import type { RdcOutputFiles } from './rdcOutputFiles';
import type { AgentToolResult } from '../agent-runtime/agent/AgentTool';
import type { RdcCliInvokerSettings } from '@shared/types/settings';
import type { RdcCancellation, RdcOperationFrame } from './RdcOperationWatcher';

/** Who runs a catalog operation, on which replay, and how its effects are settled. */
export interface RdcCallScope {
  sessionId: string;
  projectId: string;
  /** The session whose replay binding the UI observes: the root of a delegated lease. */
  observedSessionId: string;
  lease: RdcContextLease;
  replaySessionId: string;
  frozenCaptureId: string | undefined;
  cli: RdcCliInvokerSettings;
  toolCallId: string;
  signal: AbortSignal | undefined;
  /** A read-only observation returns the replay to its entry event and records no UI observation. */
  readOnly: boolean;
}

/** The authorized operation, its main-resolved arguments and the staging of its declared outputs. */
export interface RdcAdmittedCall {
  operation: string;
  definition: RdcOperationDefinition;
  args: Record<string, unknown>;
  outputs: RdcOutputFiles;
}

type ReplayState = { process: ReturnType<typeof parseRdcProcessIdentity>; replacements: string };
type PreservationBasis = 'pure-read' | 'operation-not-run' | 'result-proven' | 'native-proof' | 'position-verified';
type Preservation = { retained: boolean; basis?: PreservationBasis };
type EntryState = 'entry' | 'moved' | 'changed';

const POSITION_EFFECTS: ReadonlySet<string> = new Set(['replay_position', 'replay_position_temporary']);

/** A constant-buffer read whose contents can exceed the captured stdout while the replay stays verifiable. */
function isTruncatedBufferCandidate(admitted: RdcAdmittedCall): boolean {
  const { operation, args, definition } = admitted;
  return (
    operation === 'rd.pipeline.get_constant_buffers' &&
    args.include_contents === true &&
    definition.effects.length === 1 &&
    definition.effects[0] === 'replay_position'
  );
}

/** Why the lease is quarantined; a cancelled operation names what RDC-Tool's cancel receipt said. */
function uncertainOutcomeReason(
  signal: AbortSignal | undefined,
  cancellation: RdcCancellation | undefined,
  error: unknown,
): string {
  const recover = 'inspect and recover through the capture lifecycle before further execution.';
  // A stuck or lost worker keeps the stack dump RDC-Tool wrote before stopping it.
  const stack = error instanceof RdcNativeFailure ? error.processFailure?.stack_log?.path : undefined;
  if (!signal?.aborted)
    return `Native operation outcome is uncertain${stack ? ` (worker stack log: ${stack})` : ''}; ${recover}`;
  const exit = cancellation?.status === 'settled' ? cancellation.workerExit : undefined;
  const receipt = !cancellation
    ? 'no cancel receipt'
    : cancellation.status === 'unconfirmed'
      ? `cancel receipt unavailable: ${cancellation.reason}`
      : `RDC-Tool ${cancellation.outcome}${exit ? `; worker ${exit.exitConfirmed ? 'exit confirmed' : 'exit unconfirmed'}` : ''}`;
  return `Native operation was cancelled (${receipt}); ${recover}`;
}

/** The main-qualified failure the model and UI receive: native details apart from what main verified. */
function qualifiedNativeFailure(
  error: RdcNativeFailure,
  input: {
    operation: string;
    preservation: Preservation;
    replayIdentity: Record<string, unknown>;
    invocation: ReturnType<typeof rdcInvocationRecord> | undefined;
  },
): AgentToolResult {
  const { retained, basis } = input.preservation;
  const proof: Record<string, unknown> = {};
  if (retained) {
    if (error.effectsNotAttempted) Object.assign(proof, { effects_attempted: false, context_preserved: true });
    const restored = error.screenshotTargetRestoration ?? error.inspectionRestoration;
    if (restored) Object.assign(proof, { replay_state_restored: true, restored_event_id: restored.eventId });
  }
  const nativeDetails = error.nativeError.details && modelVisibleRdcFailureDetails(error.nativeError.details);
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
    rdcExecutionIdentity: input.replayIdentity,
    invocation: input.invocation,
  };
  return toolFailure('RDC_NATIVE_FAILURE', JSON.stringify(details), details);
}

/** Record, for the UI observing the owning session, where the operation left the replay. */
async function recordObservation(scope: RdcCallScope, operation: string): Promise<void> {
  const { rdcSessionService } = await import('./RdcSessionService');
  await rdcSessionService.observeAgentOperation(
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
export class RdcCall {
  private phase: RdcCallPhase = 'preflight';
  private admitted?: RdcAdmittedCall;
  // The receipt `daemon cancel` settled the operation with, when the turn was cancelled while it ran.
  private cancellation?: RdcCancellation;
  private lastInvocation?: ReturnType<typeof rdcInvocationRecord>;
  // Set by readReplayEvent on every replay read.
  private lastReplayState: ReplayState | null = null;
  private originalEvent?: number;
  private originalReplayState: ReplayState | null = null;
  private truncatedBufferRead = false;

  constructor(private readonly scope: RdcCallScope) {}

  /** The operation is authorized; a failure before this point was rejected before anything ran. */
  admit(admitted: RdcAdmittedCall): void {
    this.admitted = admitted;
  }

  /** Every step after admission runs on the admitted call. */
  private call(): RdcAdmittedCall {
    return this.admitted!;
  }

  /** The owning lease, its context and its replay/capture identity are still the ones this call was admitted with. */
  private owns(): boolean {
    const { lease, frozenCaptureId } = this.scope;
    try {
      const current = assertRdcContextLeaseOwnership({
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
    onProgress?: (frame: RdcOperationFrame) => void,
  ) {
    const { lease, signal, cli } = this.scope;
    return rdcCliInvokerService.executeCLI(
      'call',
      [operation, '--args-json', JSON.stringify(args), '--daemon-context', lease.contextId],
      { abortSignal: signal, contextId: lease.contextId, settings: cli, ...(onProgress ? { onProgress } : {}) },
    );
  }

  private readState(snapshot: RdcNativeEnvelope): ReplayState | null {
    const sessions = snapshot.data.sessions;
    const selected = Array.isArray(sessions)
      ? (sessions.find((item) => item && typeof item === 'object' && item.session_id === this.scope.replaySessionId) as
          Record<string, unknown> | undefined)
      : undefined;
    if (!selected || selected.capture_file_id !== this.scope.frozenCaptureId) return null;
    if (!Array.isArray(selected.shader_replacements)) return null;
    try {
      return {
        process: parseRdcProcessIdentity((snapshot.meta as Record<string, unknown> | undefined)?.process_identity),
        replacements: rdcDigest(selected.shader_replacements),
      };
    } catch {
      // Missing native identity cannot prove restoration.
      return null;
    }
  }

  /** The replay's active event, verified to be this context and replay session; records its process and replacements. */
  async readReplayEvent(): Promise<number> {
    this.lastInvocation = rdcInvocationRecord('rd.session.get_context', {});
    const response = await this.execute('rd.session.get_context', {});
    if (response.cancellation) this.cancellation = response.cancellation;
    const snapshot = parseRdcNativeResult(response, undefined, 'rd.session.get_context');
    const runtime = snapshot.data.runtime as Record<string, unknown> | undefined;
    if (
      snapshot.data.context_id !== this.scope.lease.contextId ||
      snapshot.data.current_session_id !== this.scope.replaySessionId ||
      !Number.isSafeInteger(runtime?.active_event_id) ||
      Number(runtime?.active_event_id) < 0
    ) {
      throw new AppError('RDC_CLI_PROTOCOL', 'cannot verify temporary replay identity and position.');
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
  async native(onProgress?: (frame: RdcOperationFrame) => void): Promise<RdcNativeEnvelope> {
    const admitted = this.call();
    this.lastInvocation = rdcInvocationRecord(admitted.operation, admitted.args);
    this.phase = 'native';
    const result = await this.execute(admitted.operation, admitted.outputs.args, onProgress);
    this.cancellation = result.cancellation;
    this.truncatedBufferRead =
      isTruncatedBufferCandidate(admitted) && result.exitCode === 0 && result.stdoutTruncated === true;
    this.scope.signal?.throwIfAborted();
    const payload = parseRdcNativeResult(result, undefined, admitted.operation);
    this.phase = 'verifying';
    this.verifyIdentity(payload);
    await this.verifyTemporaryRestoration(payload);
    return payload;
  }

  private verifyIdentity(payload: RdcNativeEnvelope): void {
    const { operation, definition } = this.call();
    const { lease, replaySessionId, frozenCaptureId } = this.scope;
    if (
      payload.result_kind !== operation ||
      (payload.data.context_id !== undefined && payload.data.context_id !== lease.contextId) ||
      (payload.data.session_id !== undefined && payload.data.session_id !== replaySessionId) ||
      (definition.scope === 'capture' && payload.data.capture_file_id !== frozenCaptureId)
    ) {
      throw new AppError('RDC_CLI_PROTOCOL', 'operation or replay identity mismatch; no receipt issued.');
    }
    const after = assertRdcContextLeaseOwnership({ sessionId: this.scope.sessionId, projectId: this.scope.projectId });
    if (!after || after.version !== lease.version || after.contextId !== lease.contextId) {
      throw new AppError(
        'RDC_EXECUTION_DENIED',
        'replay ownership changed during execution; inspect state before retrying.',
      );
    }
  }

  private async verifyTemporaryRestoration(payload: RdcNativeEnvelope): Promise<void> {
    const { definition } = this.call();
    if (!definition.effects.includes('replay_position_temporary') || this.originalEvent === undefined) return;
    if (
      payload.data.replay_state_restored !== true ||
      payload.data.restored_event_id !== this.originalEvent ||
      (await this.readReplayEvent()) !== this.originalEvent
    ) {
      throw new AppError('RDC_CLI_PROTOCOL', 'temporary replay operation did not prove restoration.');
    }
  }

  private sameReplayState(): boolean {
    const current = this.lastReplayState;
    const original = this.originalReplayState;
    return current !== null && original !== null && rdcDigest(current) === rdcDigest(original);
  }

  private async entryState(): Promise<EntryState> {
    const event = await this.readReplayEvent();
    if (!this.sameReplayState()) return 'changed';
    return event === this.originalEvent ? 'entry' : 'moved';
  }

  private async selectEntryEvent(event: number): Promise<void> {
    const args = { session_id: this.scope.replaySessionId, event_id: event };
    this.lastInvocation = rdcInvocationRecord('rd.event.set_active', args);
    const response = await this.execute('rd.event.set_active', args);
    if (response.cancellation) this.cancellation = response.cancellation;
    const result = parseRdcNativeResult(response, undefined, 'rd.event.set_active');
    if (result.data.active_event_id !== event)
      throw new AppError('RDC_PROBE_RESTORE_UNCONFIRMED', 'RDC-Tool did not confirm the entry event.');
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
        'RDC_PROBE_RESTORE_UNCONFIRMED',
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

  private async nativeRestorationVerified(native: RdcNativeFailure | null): Promise<boolean> {
    const { definition } = this.call();
    const { lease, replaySessionId } = this.scope;
    const restoration =
      (definition.name === 'rd.export.screenshot' ? native?.screenshotTargetRestoration : null) ??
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
   * RDC-Tool claimed is verified above, and one the replay contradicts is not overridden here.
   */
  private async positionVerified(error: unknown, native: RdcNativeFailure | null): Promise<boolean> {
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
   * changed the replay, RDC-Tool's no-effect proof, a verified restoration of the original event, a position-only
   * operation whose replay is verified back at its entry, or a truncated buffer read whose replay is verified.
   */
  private async qualify(error: unknown): Promise<Preservation> {
    const { definition } = this.call();
    const aborted = this.scope.signal?.aborted === true;
    const phase = this.phase;
    const unchanged = !rdcFailureQuarantines({ phase, definition, error, aborted, cancellation: this.cancellation });
    if (unchanged && this.owns())
      return {
        retained: true,
        basis: phase === 'settled' ? 'result-proven' : phase === 'preflight' ? 'operation-not-run' : 'pure-read',
      };
    if (aborted || !(error instanceof Error)) return { retained: false };
    const native = error instanceof RdcNativeFailure ? error : null;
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
      registerRdcFault({
        sessionId: scope.sessionId,
        expectedVersion: scope.lease.version,
        operation,
        nativeArgs: args,
        cause: scope.signal?.aborted ? 'RDC_OPERATION_CANCELLED' : rdcFaultCode(error),
        reason: uncertainOutcomeReason(scope.signal, this.cancellation, error),
      });
    }
    if (error instanceof RdcNativeFailure)
      error.deliveryResult = qualifiedNativeFailure(error, {
        operation,
        preservation,
        replayIdentity: rdcExecutionIdentity(scope),
        invocation: failedInvocation,
      });
  }

  close(): void {
    this.admitted?.outputs.close();
  }
}

/** The product session, context, replay and capture an operation's result belongs to. */
export function rdcExecutionIdentity(scope: RdcCallScope) {
  return {
    productSessionId: scope.sessionId,
    contextId: scope.lease.contextId,
    replaySessionId: scope.replaySessionId,
    captureFileId: scope.frozenCaptureId,
  };
}

/** Run one catalog operation under the replay's serial lock; a failure of an admitted call is qualified first. */
export function runRdcCall<T>(scope: RdcCallScope, body: (call: RdcCall) => Promise<T>): Promise<T> {
  return runRdcOperation(scope.lease.contextId, async () => {
    scope.signal?.throwIfAborted();
    const queued = assertRdcContextLeaseOwnership({ sessionId: scope.sessionId, projectId: scope.projectId });
    if (!queued || queued.version !== scope.lease.version || queued.contextId !== scope.lease.contextId) {
      throw new AppError('RDC_EXECUTION_DENIED', 'binding changed while queued.');
    }
    const call = new RdcCall(scope);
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
