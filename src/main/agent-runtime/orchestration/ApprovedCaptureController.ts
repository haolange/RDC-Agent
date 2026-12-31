import { randomUUID } from 'node:crypto';
import { GENERAL_AGENT_ID } from '@shared/types/agent';
import { AppError } from '@shared/errors/appError';
import { extractErrorCodeFromError } from '@shared/utils/errorCodeToken';
import {
  sameGpuLifecyclePosition,
  type GpuLifecyclePoint,
  type GpuLostWithProcess,
} from '../../gpu-tool/GpuLifecycleReceipts';
import { getGpuTurnBinding, type GpuLeaseIdentity } from '../../gpu-tool/GpuTurnBindings';
import { observedGpuProcessIdentity } from '../../gpu-tool/GpuProcessIdentity';
import { lifecycleLedger, type LifecycleLedger } from '../../runtime/LifecycleLedger';
import { GPU_RECOVERY_ATTEMPT_LIMIT } from '../../gpu-tool/GpuRecoveryClassification';
import type { CaptureExit, CaptureReadiness } from '@shared/types/captureReplay';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { InvestigationPlanContract } from '../../sessions/run/investigationPlanContract';
import type { InvestigationContentRef } from '@shared/types/renderdocInvestigation';
import type { TaskRuntimeEpoch } from '../tasks/taskExecutionSchemas';
import type { GpuRecoveryClassification } from '../../gpu-tool/GpuRecoveryClassification';
import type { ToolExecutionContext } from '../agent/AgentTool';
import type { CompactionCaptureHostFacts } from '../context/CompactionHostFacts';
import type { TurnHandle } from './TurnCoordinator';
import type { ApprovedCaptureHost, CaptureComparison, Prepared, RecoveryFacts } from './ApprovedCaptureHostContract';
import type { GpuComparisonOptions } from '../../gpu-tool/GpuCaptureComparison';
import type { GpuCaptureComparisonArgs } from '../../gpu-tool/GpuToolInput';

type Destination = { inputId: string; contentSha256: string; deviceId: string };
type PendingRecord = NonNullable<ReturnType<ApprovedCaptureHost['pendingRecord']>>;
type ReceiptBase = ReturnType<ApprovedCaptureController['base']>;

export interface CaptureRestoreFailureEntry {
  source: 'restore' | 'status';
  code: string;
  exit: CaptureExit;
}
export interface CaptureRestoreBlock {
  action?: CaptureRestoreFailureEntry;
  status?: CaptureRestoreFailureEntry;
}

const AGENT_LIFTABLE_CAPTURE_CODES: ReadonlySet<string> = new Set([
  'GPU_CONTEXT_QUARANTINED',
  'GPU_SWITCH_CHILD_ACTIVE',
  'GPU_SWITCH_EXPERIMENT_OPEN',
  'GPU_SWITCH_REPLACEMENTS_ACTIVE',
  'GPU_RECOVERY_REPLACEMENTS_ACTIVE',
]);

/** The one exit a recovery failure leaves: only an unexplained process change needs the app restarted. */
export function captureExitFor(code: string): CaptureExit {
  return code === 'GPU_RECOVERY_PROCESS_UNEXPLAINED' ? 'restart' : 'ask-user';
}

/** Exit classification for capture restore/status failures: separates agent-liftable prerequisites from user/restart exits. */
export function captureRestoreExitFor(code: string): CaptureExit {
  if (code === 'GPU_INITIAL_STATE_UNVERIFIED' || code === 'GPU_TURN_NOT_ACTIVE') return 'restart';
  if (AGENT_LIFTABLE_CAPTURE_CODES.has(code)) return 'agent-recover';
  return captureExitFor(code);
}

/** The owning General preserves its signed entry; a frozen capture scope also permits listed input changes. */
export class ApprovedCaptureController {
  private original: GpuLifecyclePoint | null | undefined;
  private baseline: InvestigationContentRef | null = null;
  private baselineRecordedAt: number | null = null;
  private lastVerified: GpuLifecyclePoint | null = null;
  private recoveryAdmission: { revision: number; guard: () => void } | null = null;
  /** Set when this turn adopted an earlier turn's unresolved baseline whose lease is quarantined. */
  private adoptedBaselineTurnId: string | null = null;
  private pendingRecovery = false;
  /** The failure the last recovery rebuilt from; the same failure right after it is not rebuilt again. */
  private lastRecoveredCause: string | null = null;
  private lastFailure: string | null = null;
  private restoreBlock: CaptureRestoreBlock | null = null;
  private startupBlock: { code: ErrorCode; reason: string; exit: CaptureExit } | null = null;
  constructor(
    private readonly input: {
      sessionId: string;
      projectId: string;
      planUri: string | null;
      planHash: string | null;
      captureScope?: InvestigationPlanContract['captureScope'];
      turn: TurnHandle;
      host: ApprovedCaptureHost;
      ledger?: Pick<LifecycleLedger, 'record'>;
    },
  ) {}

  /**
   * Before live work: a faulted replay or the unresolved baseline this turn answers for is recovered by the host
   * first, then the user's original position is observed and signed as this turn's baseline. A recovery that
   * rebuilt the replay moves the turn to it first (see `adoptRecoveredReplay`). A recovery that fails ends the turn
   * here, before any tool runs against a replay that cannot be used.
   */
  async initialize(): Promise<void> {
    this.input.host.assertPlan();
    const quarantined = this.input.host.quarantinedContext();
    const record = this.unresolvedEntry();
    if (quarantined && record && this.continuesChain(record, quarantined)) return this.adoptPendingRecovery(record);
    if (record || this.input.host.sessionFaulted()) {
      await this.input.host.recoverSession(record?.ref ?? null);
      if (!this.input.host.bindingCurrent(this.current().binding)) return this.adoptRecoveredReplay(record);
    }
    this.original = await this.input.host.snapshot(this.current().binding, this.input.turn.signal);
    this.lastVerified = this.original;
    this.input.host.prepareReceipts();
    const recordedAt = Date.now();
    this.baselineRecordedAt = recordedAt;
    this.baseline = this.input.host.writeReceipt({
      ...this.base(randomUUID()),
      recordedAt,
      event: 'baseline',
      original: this.original,
    });
  }

  /**
   * The entry this turn restores before it works. An approved capture scope answers for whatever the session left
   * unresolved. Without one the turn answers only for the replay that is open: an entry on another replay neither
   * stops it nor is restored by it, and stays with the person in Capture.
   */
  private unresolvedEntry(): PendingRecord | null {
    if (this.input.captureScope) return this.input.host.pendingRecord();
    const identity = this.current().binding.identity;
    return identity && this.input.host.pendingRecord({ contextId: identity.contextId, leaseVersion: identity.version });
  }

  /**
   * The host's recovery left a replay this turn's frozen binding does not own. An approved execution moves to it as a
   * signed runtime epoch before its baseline; a turn without an approved plan records no epochs, so the rebuilt replay
   * serves its next turn. A restored earlier baseline stays the signed original.
   */
  private async adoptRecoveredReplay(record: PendingRecord | null): Promise<void> {
    if (this.input.planUri === null)
      throw new AppError('GPU_REPLAY_REBUILT_NEXT_TURN', 'the replay was rebuilt after this turn froze its binding.');
    const original = record ? record.baseline.original : null;
    await this.signRecoveredReplay({
      previous: this.current(),
      original,
      ...(record ? { expected: original } : {}),
      restored: record !== null,
      signal: this.input.turn.signal,
    });
  }

  /** The unresolved chain is this plan's, and its last signed position names the quarantined lease. */
  private continuesChain(record: PendingRecord, quarantined: { contextId: string; leaseVersion: number }): boolean {
    return (
      this.input.planUri !== null &&
      record.baseline.planUri === this.input.planUri &&
      record.baseline.planHash === this.planHash() &&
      record.latest?.native.contextId === quarantined.contextId &&
      record.latest.native.leaseVersion === quarantined.leaseVersion
    );
  }

  /**
   * A new turn of the same plan that meets its quarantined lease continues the unresolved chain: the earlier
   * baseline stays the user's original, the last signed position on that lease is the last verified one, and only
   * recovery may act until the lease is rebuilt.
   */
  private adoptPendingRecovery(record: PendingRecord): void {
    this.original = record.baseline.original;
    this.baseline = record.ref;
    this.baselineRecordedAt = record.baseline.recordedAt;
    this.adoptedBaselineTurnId = record.baseline.turnId;
    this.lastVerified = record.latest;
    this.pendingRecovery = true;
  }

  async select(
    inputId: string,
    signal?: AbortSignal,
  ): Promise<{ changed: boolean; receipt?: InvestigationContentRef; current: GpuLifecyclePoint | null }> {
    this.assertRecovered();
    const destination = this.plannedDestination(inputId);
    this.input.host.assertPlan();
    await this.input.host.verifyDestination(destination);
    const from = await this.input.host.snapshot(this.current().binding, signal);
    this.lastVerified = from;
    if (sameCapture(from, destination)) return { changed: false, current: from };
    if (this.original?.native.replacementCount)
      throw new AppError('GPU_ORIGINAL_REPLACEMENTS_UNRESTORABLE', 'the original capture has active replacements.');
    const transition = await this.transition(from, destination, false, signal);
    return { changed: true, ...transition };
  }

  /** The named input of the approved plan's capture scope, on the scope's device. */
  private plannedDestination(inputId: string): Destination {
    const scope = this.input.captureScope;
    const chosen = scope?.inputs.find((item) => item.inputId === inputId);
    if (!scope || !chosen)
      throw new AppError(
        'GPU_CAPTURE_NOT_APPROVED',
        scope
          ? `input ${inputId} is not in the approved plan. Planned inputs: ${scope.inputs.map((item) => item.inputId).join(', ') || 'none'}.`
          : `input ${inputId} cannot be selected: this turn has no approved capture plan.`,
      );
    return { inputId, contentSha256: chosen.contentSha256, deviceId: scope.deviceId };
  }

  /** Compares another planned input with the current replay, which stays the owning one at its position. */
  async compare(
    inputId: string,
    args: GpuCaptureComparisonArgs,
    options: GpuComparisonOptions = {},
  ): Promise<CaptureComparison> {
    this.assertRecovered();
    const other = this.plannedDestination(inputId);
    this.input.host.assertPlan();
    await this.input.host.quiescent();
    const live = await this.input.host.snapshot(this.current().binding, options.signal);
    this.lastVerified = live;
    if (!live) throw new AppError('GPU_COMPARE_NO_REPLAY');
    return this.input.host.compare(destinationOf(live), other, args, this.current().binding, options);
  }

  get restorationBlock(): CaptureRestoreBlock | null {
    return this.restoreBlock ? structuredClone(this.restoreBlock) : null;
  }

  get startupUnavailable(): { code: ErrorCode; reason: string; exit: CaptureExit } | null {
    return this.startupBlock ? { ...this.startupBlock } : null;
  }

  recordStartupUnavailable(error: { code: ErrorCode; message: string }): {
    code: ErrorCode;
    reason: string;
    exit: CaptureExit;
  } {
    this.startupBlock = {
      code: error.code,
      reason: error.message,
      exit: captureExitFor(error.code),
    };
    return { ...this.startupBlock };
  }

  restorationFailures(): CaptureRestoreFailureEntry[] {
    const entries: CaptureRestoreFailureEntry[] = [];
    if (this.restoreBlock?.action) entries.push({ ...this.restoreBlock.action });
    if (this.restoreBlock?.status) entries.push({ ...this.restoreBlock.status });
    else if (this.startupBlock)
      entries.push({ source: 'status', code: this.startupBlock.code, exit: this.startupBlock.exit });
    return entries;
  }

  /** Authoritative host capture identity and readiness snapshot for compaction host-facts injection. */
  captureIdentitySnapshot(): CompactionCaptureHostFacts {
    const point = this.lastVerified ?? this.original;
    const failureCodes = this.restorationFailures().map((entry) => entry.code);
    return {
      contextId: point?.native.contextId ?? null,
      replaySessionId: point?.native.replaySessionId ?? null,
      inputId: point?.inputId ?? null,
      signedEntryInputId: this.original?.inputId ?? null,
      signedEntryContextId: this.original?.native.contextId ?? null,
      matchesSignedEntry: Boolean(this.original && this.lastVerified && samePosition(this.lastVerified, this.original)),
      readiness: this.readiness(),
      ...(failureCodes.length ? { failureCodes } : {}),
    };
  }

  /** Live capture work is admitted only on a healthy lease; a quarantined one first needs capture_recover. */
  assertLiveAccess(recovers = false): void {
    if (recovers) this.assertReady();
    else this.assertRecovered();
  }

  /**
   * Whether live capture work can run now, and if not, who can change that: an uninitialized or ended turn needs a
   * new turn, and a quarantined lease needs a recovery, which the host runs itself after the call that caused it.
   */
  readiness(): CaptureReadiness {
    if (this.startupBlock) return { state: 'blocked', code: this.startupBlock.code, exit: this.startupBlock.exit };
    if (this.original === undefined) return { state: 'blocked', code: 'GPU_INITIAL_STATE_UNVERIFIED', exit: 'restart' };
    if (!this.input.turn.isLive(this.input.turn.generation))
      return { state: 'blocked', code: 'GPU_TURN_NOT_ACTIVE', exit: 'restart' };
    if (this.quarantined()) return { state: 'blocked', code: 'GPU_CONTEXT_QUARANTINED', exit: 'agent-recover' };
    return { state: 'ready' };
  }

  /** The owning lease is quarantined, or this turn adopted one that still waits for its recovery. */
  quarantined(): boolean {
    return this.pendingRecovery || this.input.host.quarantinedContext() !== null;
  }

  /** Check the last host-verified capture and device against the plan and the exact replay being changed. */
  coversBoundReplay(identity: GpuLeaseIdentity): boolean {
    const point = this.lastVerified;
    return (
      !!point &&
      this.readiness().state === 'ready' &&
      identity.ownerSessionId === this.input.sessionId &&
      point.native.contextId === identity.contextId &&
      point.native.leaseVersion === identity.version &&
      point.native.replaySessionId === identity.runtimeContext?.replaySessionId &&
      point.native.captureFileId === identity.runtimeContext.captureFileId &&
      this.coversInput(point)
    );
  }

  /** No cross-capture scope restricts this controller to the input actually observed at entry. */
  private coversInput(point: GpuLifecyclePoint): boolean {
    const scope = this.input.captureScope;
    return scope
      ? point.deviceId === scope.deviceId &&
          scope.inputs.some((item) => item.inputId === point.inputId && item.contentSha256 === point.contentSha256)
      : !!this.original && sameCapture(point, this.original);
  }

  /** The signed entry point belongs only to its owning General turn. */
  restorationBaselineFor(
    scope: Pick<ToolExecutionContext, 'sessionId' | 'projectId' | 'turnId' | 'agentId' | 'accessCeiling'>,
  ) {
    if (
      scope.sessionId !== this.input.sessionId ||
      scope.projectId !== this.input.projectId ||
      scope.turnId !== this.input.turn.turnId ||
      scope.agentId !== GENERAL_AGENT_ID ||
      scope.accessCeiling !== 'full'
    )
      return null;
    if (!this.input.turn.isLive(this.input.turn.generation))
      return { available: false as const, reason: 'GPU_TURN_NOT_ACTIVE' };
    if (this.original === undefined || !this.baseline)
      return { available: false as const, reason: 'GPU_INITIAL_STATE_UNVERIFIED' };
    return { available: true as const, original: structuredClone(this.original), receipt: { ...this.baseline } };
  }

  /** Close the durable recovery record only after the final user position is observed. */
  async recordTerminalRestoration(signal?: AbortSignal): Promise<boolean> {
    if (!this.baseline || this.original === undefined) return false;
    this.assertRecovered();
    this.input.host.assertPlan();
    const observed = await this.input.host.snapshot(this.current().binding, signal);
    if (!sameGpuLifecyclePosition(observed, this.original)) return false;
    // An adopted baseline is closed under the turn that signed it, as the user's own restore does.
    const turnId = this.adoptedBaselineTurnId ?? this.input.turn.turnId;
    this.input.host.writeReceipt({
      ...this.base(randomUUID()),
      recordedAt: Math.max(Date.now(), this.baselineRecordedAt ?? 0),
      turnId,
      event: 'resolved',
      baseline: this.baseline,
      observed,
    });
    return true;
  }

  async restorationStatus(signal?: AbortSignal) {
    try {
      this.assertRecovered();
      this.input.host.assertPlan();
      const current = await this.input.host.snapshot(this.current().binding, signal);
      this.lastVerified = current;
      const restored = samePosition(current, this.original!);
      if (restored) {
        this.restoreBlock = null;
      } else if (this.restoreBlock?.status) {
        this.restoreBlock = this.restoreBlock.action ? { action: this.restoreBlock.action } : null;
      }
      return {
        restored,
        original: structuredClone(this.original!),
        current: structuredClone(current),
        receipt: { ...this.baseline! },
      };
    } catch (error) {
      this.recordRestoreBlock('status', error);
      throw error;
    }
  }

  async restore(signal?: AbortSignal): Promise<{ changed: boolean; receipt?: InvestigationContentRef }> {
    try {
      const result = await this.restorePosition(signal);
      this.restoreBlock = null;
      return result;
    } catch (error) {
      this.recordRestoreBlock('restore', error);
      throw error;
    }
  }

  private recordRestoreBlock(source: 'restore' | 'status', error: unknown): void {
    const code = extractErrorCodeFromError(error) ?? 'GPU_RESTORE_UNCONFIRMED';
    const entry: CaptureRestoreFailureEntry = { source, code, exit: captureRestoreExitFor(code) };
    this.restoreBlock =
      source === 'restore' ? { ...this.restoreBlock, action: entry } : { ...this.restoreBlock, status: entry };
  }

  private async restorePosition(
    signal?: AbortSignal,
  ): Promise<{ changed: boolean; receipt?: InvestigationContentRef }> {
    this.assertRecovered();
    this.input.host.assertPlan();
    if (this.lastFailure !== null) return this.restoreAfterFailedSwitch(signal);
    const from = await this.input.host.snapshot(this.current().binding, signal);
    this.lastVerified = from;
    if (!this.input.captureScope && (!from || !this.coversInput(from)))
      throw new AppError('GPU_RESTORE_OWNER_INVALID', 'the current replay differs from the signed entry.');
    if (samePosition(from, this.original!)) return { changed: false };
    if (this.original && sameCapture(from, this.original)) {
      await this.input.host.quiescent();
      if (!from || from.native.replacementFingerprint !== this.original.native.replacementFingerprint) {
        throw new AppError('GPU_ORIGINAL_REPLACEMENTS_UNRESTORABLE', 'replacement state differs from the saved state.');
      }
      // Event observation selects a target automatically; reopening can recover a
      // signed entry with no selected target without claiming that target was cleared.
      if (!this.original.target && !this.original.isFinalOutput && !this.original.native.replacementCount) {
        await this.input.host.verifyDestination(destinationOf(this.original));
        const transition = await this.transition(from, destinationOf(this.original), true, signal);
        return { changed: true, receipt: transition.receipt };
      }
      this.input.host.prepareReceipts();
      const operationId = randomUUID();
      const base = this.base(operationId);
      const intent = this.input.host.writeReceipt({
        ...base,
        event: 'intent',
        original: this.original,
        from,
        destination: destinationOf(this.original),
      });
      try {
        await this.input.host.restorePosition(this.original, this.current().binding, signal);
        const to = await this.input.host.snapshot(this.current().binding, signal);
        if (
          !to ||
          !samePosition(to, this.original) ||
          from.native.contextId !== to.native.contextId ||
          from.native.leaseVersion !== to.native.leaseVersion ||
          JSON.stringify(from.native.processIdentity) !== JSON.stringify(to.native.processIdentity)
        ) {
          throw new AppError(
            'GPU_RESTORE_UNCONFIRMED',
            'position, target or process identity does not match the saved state.',
          );
        }
        this.lastVerified = to;
        return {
          changed: true,
          receipt: this.input.host.writeReceipt({
            ...base,
            recordedAt: Date.now(),
            event: 'position-restored',
            intent,
            from,
            to,
            runtimeFingerprint: this.current().plan.fingerprint,
          }),
        };
      } catch (error) {
        this.fail(intent, base, from, error, true);
        throw error;
      }
    }
    if (this.original?.native.replacementCount)
      throw new AppError(
        'GPU_ORIGINAL_REPLACEMENTS_UNRESTORABLE',
        'cannot reconstruct original replacements after a capture switch.',
      );
    if (this.original) await this.input.host.verifyDestination(destinationOf(this.original));
    const transition = await this.transition(from, this.original ? destinationOf(this.original) : null, true, signal);
    return { changed: true, receipt: transition.receipt };
  }

  /**
   * A failed switch can close the entry replay before the destination fails, leaving no replay to verify or move.
   * The host's session recovery, the same one Capture runs, restores this turn's signed entry under the turn's lock
   * and resolves its chain; the turn then signs a transition receipt for its runtime epoch before signing a new
   * baseline. Any mid-flight failure quarantines the owning lease so readiness never reports ready on half-state.
   */
  private async restoreAfterFailedSwitch(
    signal?: AbortSignal,
  ): Promise<{ changed: true; receipt: InvestigationContentRef }> {
    const previous = this.current();
    const from = this.lastVerified;
    let signed: { base: ReceiptBase; intent: InvestigationContentRef } | undefined;
    try {
      await this.input.host.recoverSession(this.baseline);
      const original = this.original ?? null;
      const receipt = await this.signRecoveredReplay({
        previous,
        original,
        expected: original,
        restored: true,
        signal,
        onIntent: (base, intent) => (signed = { base, intent }),
      });
      this.lastFailure = null;
      return { changed: true, receipt };
    } catch (error) {
      if (signed) {
        this.fail(signed.intent, signed.base, from, error, true);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        const cause = extractErrorCodeFromError(error) ?? 'GPU_RESTORE_UNCONFIRMED';
        this.input.host.quarantineChanged(from, { cause, reason: message }, true);
      }
      throw error;
    }
  }

  /**
   * After the host's session recovery: re-prepare when the recovered replay is not the one the turn's binding froze,
   * observe it (it must equal `expected` when given), sign the transition and a new baseline on it. A changed identity
   * becomes a runtime epoch of this approved execution.
   */
  private async signRecoveredReplay(input: {
    previous: Prepared;
    original: GpuLifecyclePoint | null;
    expected?: GpuLifecyclePoint | null;
    restored: boolean;
    signal?: AbortSignal;
    onIntent?: (base: ReceiptBase, intent: InvestigationContentRef) => void;
  }): Promise<InvestigationContentRef> {
    const { previous, original, signal } = input;
    const next = this.input.host.bindingCurrent(previous.binding)
      ? previous
      : await this.input.host.reprepare(previous, signal);
    const observed = await this.input.host.snapshot(next.binding, signal);
    if (input.expected !== undefined && !samePosition(observed, input.expected))
      throw new AppError('GPU_RESTORE_UNCONFIRMED', 'original capture position or target was not restored.');
    this.input.host.prepareReceipts();
    const base = this.base(randomUUID());
    const destination = original ? destinationOf(original) : null;
    const intent = this.input.host.writeReceipt({ ...base, event: 'intent', original, from: null, destination });
    input.onIntent?.(base, intent);
    const transitionAt = Date.now();
    const receipt = this.input.host.writeReceipt({
      ...base,
      recordedAt: transitionAt,
      event: 'transition',
      intent,
      from: null,
      to: observed,
      previousFingerprint: previous.plan.fingerprint,
      runtimeFingerprint: next.plan.fingerprint,
      restored: input.restored,
    });
    if (next !== previous) await this.adoptEpoch(previous, next, receipt, transitionAt);
    const baselineAt = Math.max(Date.now(), transitionAt + 1);
    this.baseline = this.input.host.writeReceipt({
      ...this.base(randomUUID()),
      recordedAt: baselineAt,
      event: 'baseline',
      original: observed,
    });
    this.original = observed;
    this.baselineRecordedAt = baselineAt;
    this.lastVerified = observed;
    return receipt;
  }

  /** A changed replay continues under the re-prepared plan; the receipt is the signed fact that changed it. */
  private async adoptEpoch(
    previous: Prepared,
    next: Prepared,
    receipt: InvestigationContentRef,
    recordedAt: number,
  ): Promise<void> {
    const epoch: TaskRuntimeEpoch = {
      previousFingerprint: previous.plan.fingerprint,
      runtimeFingerprint: next.plan.fingerprint,
      receipt,
      recordedAt,
    };
    await this.input.host.appendEpoch(epoch);
    this.input.turn.runtimePlan = next.plan;
    if (this.input.turn.taskPreparation)
      this.input.turn.taskPreparation = {
        ...this.input.turn.taskPreparation,
        runtimeFingerprint: next.plan.fingerprint,
      };
    this.input.turn.runtimeEpochs.push(epoch);
  }

  /** Join the faulted child before acquiring the shared unsafe-effects lock. */
  async prepareRecovery(permissionRevision: number, signal?: AbortSignal): Promise<void> {
    this.assertReady();
    this.input.host.assertPlan();
    if (this.recoveryAdmission) {
      if (this.recoveryAdmission.revision !== permissionRevision) throw new AppError('GPU_RECOVERY_PERMISSION_CHANGED');
      this.recoveryAdmission.guard();
      return;
    }
    const guard = this.input.host.recoveryGuard(permissionRevision);
    guard();
    const from = this.verified();
    if (!from || !this.coversInput(from))
      throw new AppError('GPU_RECOVERY_SCOPE_INVALID', 'no verified approved capture is available.');
    await this.input.host.joinRecoveryChild(signal);
    guard();
    this.recoveryAdmission = { revision: permissionRevision, guard };
  }

  /** Reopen only a main-observed fault on the same approved input and device. */
  async recover(
    signal?: AbortSignal,
  ): Promise<{ changed: true; receipt: InvestigationContentRef; current: GpuLifecyclePoint }> {
    const admission = this.recoveryAdmission;
    if (!admission) throw new AppError('GPU_RECOVERY_PREPARATION_REQUIRED');
    try {
      return await this.performRecovery(admission.guard, signal);
    } finally {
      this.recoveryAdmission = null;
    }
  }

  private async performRecovery(
    guard: () => void,
    signal?: AbortSignal,
  ): Promise<{ changed: true; receipt: InvestigationContentRef; current: GpuLifecyclePoint }> {
    this.assertReady();
    guard();
    const from = this.verified()!;
    const { openExperiments } = await this.input.host.quiescent('recovery');
    guard();
    const previous = this.current();
    const facts = await this.input.host.inspectRecovery(from, previous.binding, signal);
    guard();
    if (JSON.stringify(facts.cause) === this.lastRecoveredCause)
      throw new AppError('GPU_RECOVERY_REPEATED_FAULT', 'the same failure returned right after a rebuild.');
    this.recordStep('classified', facts);
    // A refusal acts on nothing, so it signs no intent and spends none of the turn's recovery attempts.
    if (facts.classification.decision === 'quarantined')
      throw new AppError(facts.classification.code, facts.classification.reason);
    this.input.host.prepareReceipts();
    const operationId = randomUUID();
    const base = this.base(operationId);
    const destination = destinationOf(from);
    const intent = this.input.host.writeReceipt({
      ...base,
      event: 'intent',
      original: this.original!,
      from,
      destination,
      recovery: { cause: facts.cause, observed: facts.observed, classification: facts.classification },
    });
    let stopped: InvestigationContentRef | undefined;
    const onStopped = (contextId: string) => {
      if (stopped || contextId !== from.native.contextId) throw new AppError('GPU_RECOVERY_STOP_RECEIPT_MISMATCH');
      stopped = this.input.host.writeReceipt({
        ...base,
        recordedAt: Date.now(),
        event: 'daemon-stopped',
        intent,
        contextId,
        stopped: true,
      });
    };
    try {
      signal?.throwIfAborted();
      guard();
      await this.input.host.reopenAfterFailure(destination, previous.binding, signal, onStopped, guard, {
        classification: facts.classification,
        processes: from.native.processIdentity,
      });
      signal?.throwIfAborted();
      guard();
      const next = await this.input.host.reprepare(previous, signal);
      guard();
      const to = await this.input.host.snapshot(next.binding, signal);
      guard();
      if (!to || !sameCapture(to, destination) || !stopped || to.native.contextId === from.native.contextId) {
        throw new AppError(
          'GPU_RECOVERY_RESULT_UNVERIFIED',
          'the same input and device must reopen under a new confirmed context.',
        );
      }
      const recordedAt = Date.now();
      const receipt = this.input.host.writeReceipt({
        ...base,
        recordedAt,
        event: 'transition',
        intent,
        from,
        to,
        previousFingerprint: previous.plan.fingerprint,
        runtimeFingerprint: next.plan.fingerprint,
        daemonStopped: stopped,
        restored: false,
        lostWithProcess: lostWithProcess(from, facts.classification, openExperiments),
      });
      await this.adoptEpoch(previous, next, receipt, recordedAt);
      this.lastVerified = to;
      this.pendingRecovery = false;
      this.lastRecoveredCause = JSON.stringify(facts.cause);
      this.recordStep('recovered', facts);
      return { changed: true, receipt, current: to };
    } catch (error) {
      this.fail(intent, base, from, error, true);
      this.recordStep('recovery-failed', facts, error);
      throw error;
    }
  }

  private async transition(
    from: GpuLifecyclePoint | null,
    destination: Destination | null,
    restored: boolean,
    signal?: AbortSignal,
  ): Promise<{ receipt: InvestigationContentRef; current: GpuLifecyclePoint | null }> {
    await this.input.host.quiescent();
    if (from?.native.replacementCount)
      throw new AppError(
        'GPU_SWITCH_REPLACEMENTS_ACTIVE',
        `${from.native.replacementCount} shader replacement(s) are active in the current capture; list them with shader.list_replacements and revert each with shader.revert_replacement before changing capture.`,
      );
    const failureKey = JSON.stringify({ inputId: destination?.inputId ?? null, from: from?.inputId ?? null });
    if (this.lastFailure === failureKey)
      throw new AppError('GPU_SWITCH_REPEATED_FAILURE', 'the same transition already failed in this turn.');
    this.input.host.prepareReceipts();
    const previous = this.current();
    const operationId = randomUUID();
    const base = this.base(operationId);
    const intent = this.input.host.writeReceipt({
      ...base,
      event: 'intent',
      original: this.original!,
      from,
      destination,
    });
    let stopped: InvestigationContentRef | undefined;
    const onStopped = (contextId: string) => {
      if (!from || stopped || contextId !== from.native.contextId)
        throw new AppError('GPU_SWITCH_STOP_RECEIPT_MISMATCH');
      stopped = this.input.host.writeReceipt({
        ...base,
        recordedAt: Date.now(),
        event: 'daemon-stopped',
        intent,
        contextId,
        stopped: true,
      });
    };
    try {
      signal?.throwIfAborted();
      if (destination) await this.input.host.open(destination, previous.binding, signal, onStopped);
      else await this.input.host.close(previous.binding, signal, onStopped);
      signal?.throwIfAborted();
      const next = await this.input.host.reprepare(previous, signal);
      const opened = await this.input.host.snapshot(next.binding, signal);
      if (restored && this.original && !samePosition(opened, this.original)) {
        await this.input.host.restorePosition(this.original, next.binding, signal);
      }
      const to = restored && this.original ? await this.input.host.snapshot(next.binding, signal) : opened;
      if (
        opened &&
        to &&
        (opened.native.contextId !== to.native.contextId ||
          opened.native.leaseVersion !== to.native.leaseVersion ||
          JSON.stringify(opened.native.processIdentity) !== JSON.stringify(to.native.processIdentity))
      )
        throw new AppError('GPU_RESTORE_PROCESS_MISMATCH');
      if (destination ? !sameCapture(to, destination) : to !== null)
        throw new AppError('GPU_SWITCH_RESULT_MISMATCH', 'the requested capture is not the verified current input.');
      if (restored && !samePosition(to, this.original!))
        throw new AppError('GPU_RESTORE_UNCONFIRMED', 'original capture position or target was not restored.');
      if (from && (!to || from.native.contextId !== to.native.contextId) && !stopped)
        throw new AppError('GPU_SWITCH_STOP_RECEIPT_MISSING');
      if (
        from &&
        to &&
        from.native.contextId === to.native.contextId &&
        (JSON.stringify(from.native.processIdentity) !== JSON.stringify(to.native.processIdentity) ||
          from.native.replaySessionId === to.native.replaySessionId)
      )
        throw new AppError('GPU_SWITCH_PROCESS_MISMATCH');
      const recordedAt = Date.now();
      const receipt = this.input.host.writeReceipt({
        ...base,
        recordedAt,
        event: 'transition',
        intent,
        from,
        to,
        previousFingerprint: previous.plan.fingerprint,
        runtimeFingerprint: next.plan.fingerprint,
        ...(stopped ? { daemonStopped: stopped } : {}),
        restored,
      });
      await this.adoptEpoch(previous, next, receipt, recordedAt);
      this.lastVerified = to;
      this.lastFailure = null;
      return { receipt, current: to };
    } catch (error) {
      this.lastFailure = failureKey;
      this.fail(intent, base, from, error);
      throw error;
    }
  }

  private fail(
    intent: InvestigationContentRef,
    base: ReceiptBase,
    from: GpuLifecyclePoint | null,
    error: unknown,
    force = false,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const code = extractErrorCodeFromError(error) ?? 'GPU_SWITCH_FAILED';
    this.input.host.quarantineChanged(from, { cause: code, reason: message }, force);
    this.input.host.writeReceipt({ ...base, recordedAt: Date.now(), event: 'failed', intent, code });
  }
  /** One ledger fact per recovery step: the decision, the attempt it was and how it ended. */
  private recordStep(step: string, facts: RecoveryFacts, error?: unknown): void {
    const { classification } = facts;
    const code = error !== undefined ? extractErrorCodeFromError(error) : undefined;
    const errorCode = code ?? (classification.decision === 'quarantined' ? classification.code : undefined);
    (this.input.ledger ?? lifecycleLedger).record({
      kind: 'recovery_step',
      sessionId: this.input.sessionId,
      step,
      decision: classification.decision,
      reason: `attempt ${facts.attempts + 1} of ${GPU_RECOVERY_ATTEMPT_LIMIT}: ${classification.reason}`,
      ...(errorCode ? { errorCode } : {}),
    });
  }
  /** The last verified point, carrying the latest process identity a successful result reported for its context. */
  private verified(): GpuLifecyclePoint | null {
    const point = this.lastVerified;
    const observed = point && observedGpuProcessIdentity(point.native.contextId);
    return point && observed ? { ...point, native: { ...point.native, processIdentity: observed } } : point;
  }
  private current(): Prepared {
    const plan = this.input.turn.runtimePlan;
    const binding = plan ? getGpuTurnBinding(plan) : undefined;
    if (!plan || !binding) throw new AppError('GPU_REPREPARE_FROZEN_PLAN_CHANGED', 'prepared turn is missing.');
    return { plan, binding };
  }
  /** Ready, and the owning lease is not waiting for capture_recover. */
  private assertRecovered(): void {
    const readiness = this.readiness();
    if (readiness.state === 'blocked') throw new AppError(readiness.code, readinessMessage(readiness));
  }
  /** Ready apart from a quarantine, which is what a recovery itself acts on. */
  private assertReady(): void {
    const readiness = this.readiness();
    if (readiness.state === 'blocked' && readiness.exit !== 'agent-recover')
      throw new AppError(readiness.code, readinessMessage(readiness));
  }
  private planHash(): string | null {
    return this.input.planHash?.replace(/^sha256:/u, '') ?? null;
  }
  private base(operationId: string) {
    return {
      sessionId: this.input.sessionId,
      projectId: this.input.projectId,
      turnId: this.input.turn.turnId,
      operationId,
      planUri: this.input.planUri,
      planHash: this.planHash(),
      recordedAt: Date.now(),
    };
  }
}

function readinessMessage(readiness: Extract<CaptureReadiness, { state: 'blocked' }>): string {
  return readiness.exit === 'agent-recover'
    ? 'the replay is isolated; the runtime recovers it, or recover it with capture_recover.'
    : 'live capture work needs a new turn.';
}

function lostWithProcess(
  from: GpuLifecyclePoint,
  classification: GpuRecoveryClassification,
  experiments: Array<{ experimentId: string; status: 'running' | 'polluted' }>,
): GpuLostWithProcess {
  return {
    debugHandles: { replaySessionId: from.native.replaySessionId, invalidated: 'all' },
    experiments: experiments.map((value) => ({ ...value, disposition: 'interrupted-by-infrastructure' })),
    replacementsAtLastVerified: {
      count: from.native.replacementCount,
      fingerprint: from.native.replacementFingerprint,
      rolledBack: false,
    },
    workers: classification.decision === 'rebuild' ? classification.lost.workers : [],
    newBaselineRequired: true,
  };
}
function destinationOf(point: GpuLifecyclePoint): Destination {
  return { inputId: point.inputId, contentSha256: point.contentSha256, deviceId: point.deviceId };
}
function sameCapture(point: GpuLifecyclePoint | null, expected: Destination): boolean {
  return (
    !!point &&
    point.inputId === expected.inputId &&
    point.contentSha256 === expected.contentSha256 &&
    point.deviceId === expected.deviceId
  );
}
function samePosition(left: GpuLifecyclePoint | null, right: GpuLifecyclePoint | null): boolean {
  return sameGpuLifecyclePosition(left, right);
}
