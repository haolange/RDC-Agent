import { AppError } from '@shared/errors/appError';
import { policyBudgetChain, tightestToolLedger, toolCallsLeft } from './DelegationBudget';
import type { UnresolvedItem } from '@shared/types/unresolvedWork';
/**
 * TurnCoordinator — per-session turn handles; eliminates turn-global mutable state.
 *
 * Also serves as the TurnEventSinkRegistry (Phase 4)：eventSink 挂在 TurnHandle 上，
 * 禁止再维护 Orchestrator 侧 activeTurnBySession 双轨。
 *
 * Each active turn owns: eventSink, deferred activation, pending approvals/handoff,
 * task registry hook, agent slot key, cancellation scope, generation token, producers.
 */

import type { CaptureRestoreFailureEntry } from './ApprovedCaptureController';
import type { AgentEvent } from '@shared/types/agentRuntime';
import type { AgentRole } from '@shared/types/agent';
import type { ToolDefinition } from '../core/types';
import type { ConcurrentDispatchReserveResult } from '../agent/ConcurrentToolScheduler';
import type { CompiledPolicy } from '../permissions/PolicyCompiler';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { CompletionReadinessGaps } from './TurnCompletionChecklist';

export type AbortReason =
  | 'user_stop'
  | 'branch_switch'
  | 'edit_resend'
  | 'app_shutdown'
  | 'timeout'
  | 'policy_revoke'
  | 'parent_abort'
  | 'replay_recovery'
  | 'unknown';

export interface TurnEventSink {
  onEvent?: (event: AgentEvent) => void;
  sessionId?: string | null;
  requestId?: string | null;
  projectRootPath?: string | null;
  projectId?: string | null;
  agentId?: AgentRole;
}

export interface TurnCompletionDeclaration {
  disposition: 'completed' | 'partial' | 'blocked' | 'budget_paused';
  evidenceRefs: readonly { uri: string; hash: string }[];
  /** Host-verified user override citing a session user message that authorized closing as partial or blocked. */
  userOverride?: {
    userMessageId: string;
    reason: string;
    waivedChecks?: readonly string[];
    verifiedUserMessage?: string;
  };
  /** Set by the host when an independent child finishes, outside the model's tool arguments. */
  reviewedArtifacts?: Array<{ uri: string; hash: string }>;
  /** Set by the host: the investigation records the child wrote while it ran. */
  writtenArtifacts?: Array<{ uri: string; hash: string }>;
  /** Set by the host when capture restoration could not be confirmed; outside the model's tool arguments. */
  captureRestoreFailures?: CaptureRestoreFailureEntry[];
  result?: {
    summary: string;
    outputs: Record<string, string>;
    counterevidence: readonly string[];
    unresolved: readonly UnresolvedItem[];
    scope: string;
    sideEffects: readonly string[];
    recoveryState: readonly string[];
  };
}

export interface TurnDeferredActivation {
  slotKey: string;
  allDefinitions: ToolDefinition[];
}

export interface PendingHandoff {
  turnId: string;
  fromAgentId: AgentRole;
  toProfile: AgentRole;
  prompt: string;
  label: string;
  sessionId?: string | null;
}

export interface PolicyBudgetState {
  toolCalls: number;
  subagents: number;
  childDepth: number;
  wallStartedAt: number;
  maxToolCalls: number;
  maxSubagents: number;
  maxChildDepth: number;
  maxWallTimeMs: number;
  /** Slots reserved by the concurrent dispatcher; consumed by SubagentRunner. */
  reservedSubagentSlots?: number;
}

export function assertPolicyWallTimeAllowed(maxWallTimeMs: number): void {
  if (maxWallTimeMs === 0) {
    throw new AppError('POLICY_MAX_WALL_TIME_ZERO', 'maxWallTimeMs must be greater than zero for an executable turn.');
  }
}

export function createPolicyBudgetState(
  policy?: Pick<CompiledPolicy, 'maxToolCalls' | 'maxSubagents' | 'maxChildDepth' | 'maxWallTimeMs'>,
  childDepth = 0,
  shared?: PolicyBudgetState,
): PolicyBudgetState {
  if (shared) {
    assertPolicyWallTimeAllowed(shared.maxWallTimeMs);
    return shared;
  }
  const maxWallTimeMs = policy?.maxWallTimeMs ?? Number.MAX_SAFE_INTEGER;
  assertPolicyWallTimeAllowed(maxWallTimeMs);
  return {
    toolCalls: 0,
    subagents: 0,
    childDepth,
    wallStartedAt: Date.now(),
    maxToolCalls: policy?.maxToolCalls ?? Number.MAX_SAFE_INTEGER,
    maxSubagents: policy?.maxSubagents ?? Number.MAX_SAFE_INTEGER,
    maxChildDepth: policy?.maxChildDepth ?? Number.MAX_SAFE_INTEGER,
    maxWallTimeMs,
    reservedSubagentSlots: 0,
  };
}

const refuseDispatch = (limit: string, state: string): ConcurrentDispatchReserveResult => ({
  ok: false,
  limit,
  reason: `${limit}: ${state} Nothing in this group was started.`,
});

/** Counted on the tightest ledger, so a group cut to what is left is admitted by every other one. */
function refuseToolCalls(policy: PolicyBudgetState, needed: number): ConcurrentDispatchReserveResult {
  const ledger = tightestToolLedger(policy);
  const left = toolCallsLeft(ledger);
  const max = ledger.maxToolCalls;
  return refuseDispatch(
    'maxToolCalls',
    left > 0
      ? `${left} of ${max} tool calls left, this group needs ${needed}. Send at most ${left}, saving findings first.`
      : `all ${max} tool calls are used. Give the result now; turn_complete, where offered, is not charged.`,
  );
}

export function reserveDispatchBudget(
  policy: PolicyBudgetState | undefined,
  cost: { toolCalls: number; subagents: number },
): ConcurrentDispatchReserveResult {
  if (!policy) return { ok: true };
  const chain = policyBudgetChain(policy);
  // Check every ceiling before mutating any ledger; same-turn reservations are atomic.
  for (const budget of chain) {
    if (Date.now() - budget.wallStartedAt >= budget.maxWallTimeMs)
      return refuseDispatch('maxWallTimeMs', 'the time limit has passed.');
    if (cost.toolCalls > 0 && budget.toolCalls + cost.toolCalls > budget.maxToolCalls) {
      return refuseToolCalls(policy, cost.toolCalls);
    }
    if (cost.subagents > 0 && budget.subagents + cost.subagents > budget.maxSubagents) {
      const left = Math.max(0, Math.min(...chain.map((ledger) => ledger.maxSubagents - ledger.subagents)));
      return refuseDispatch('maxSubagents', `${left} delegations left, this group needs ${cost.subagents}.`);
    }
  }
  for (const budget of chain) {
    budget.toolCalls += cost.toolCalls;
    budget.subagents += cost.subagents;
  }
  policy.reservedSubagentSlots = (policy.reservedSubagentSlots ?? 0) + cost.subagents;
  return { ok: true };
}

export function consumeReservedSubagentSlot(policy?: PolicyBudgetState): boolean {
  if (!policy || (policy.reservedSubagentSlots ?? 0) <= 0) {
    return false;
  }
  policy.reservedSubagentSlots = (policy.reservedSubagentSlots ?? 1) - 1;
  return true;
}

export interface SubagentBudget {
  maxDepth: number;
  maxChildren: number;
  maxAggregateToolCalls: number;
  maxAggregateWallMs: number;
}

export const DEFAULT_SUBAGENT_BUDGET: SubagentBudget = {
  maxDepth: 3,
  maxChildren: Number.MAX_SAFE_INTEGER,
  maxAggregateToolCalls: Number.MAX_SAFE_INTEGER,
  maxAggregateWallMs: Number.MAX_SAFE_INTEGER,
};

export type SubagentResultStatus = 'complete' | 'cancelled' | 'failed';

export interface SubagentBudgetState {
  depth: number;
  childrenSpawned: number;
  aggregateToolCalls: number;
  wallStartedAt: number;
  wallPausedMs: number;
  wallPausedAt: number | null;
  activeChildren: number;
  budget: SubagentBudget;
  /** The mission the root turn works under, inherited by every delegated child so its record writes can default to it. */
  investigationMission?: import('@shared/types/renderdocInvestigation').InvestigationMission;
}

export function createSubagentBudgetState(
  budget: SubagentBudget = DEFAULT_SUBAGENT_BUDGET,
  depth = 0,
  investigationMission?: SubagentBudgetState['investigationMission'],
): SubagentBudgetState {
  return {
    depth,
    investigationMission,
    childrenSpawned: 0,
    aggregateToolCalls: 0,
    wallStartedAt: Date.now(),
    wallPausedMs: 0,
    wallPausedAt: null,
    activeChildren: 0,
    budget,
  };
}

export function subagentActiveWallMs(state: SubagentBudgetState, now = Date.now()): number {
  if (state.childrenSpawned === 0 && state.activeChildren === 0) return 0;
  const idleMs = state.wallPausedAt === null ? 0 : Math.max(0, now - state.wallPausedAt);
  return Math.max(0, now - state.wallStartedAt - state.wallPausedMs - idleMs);
}

export function startSubagentBudgetChild(state: SubagentBudgetState, now = Date.now()): void {
  if (state.childrenSpawned === 0 && state.activeChildren === 0) state.wallStartedAt = now;
  if (state.wallPausedAt !== null) {
    state.wallPausedMs += Math.max(0, now - state.wallPausedAt);
    state.wallPausedAt = null;
  }
  state.childrenSpawned += 1;
  state.activeChildren += 1;
}

export function finishSubagentBudgetChild(state: SubagentBudgetState, now = Date.now()): void {
  if (state.activeChildren <= 0) throw new AppError('SUBAGENT_BUDGET', 'no active child to finish.');
  state.activeChildren -= 1;
  if (state.activeChildren === 0) state.wallPausedAt = now;
}

export function assertSubagentBudgetAllowsChild(state: SubagentBudgetState, now = Date.now()): void {
  if (state.depth >= state.budget.maxDepth) {
    throw new AppError('SUBAGENT_BUDGET', `maxDepth ${state.budget.maxDepth} exceeded.`);
  }
  if (state.childrenSpawned >= state.budget.maxChildren) {
    throw new AppError('SUBAGENT_BUDGET', `maxChildren ${state.budget.maxChildren} exceeded.`);
  }
  if (state.aggregateToolCalls >= state.budget.maxAggregateToolCalls) {
    throw new AppError('SUBAGENT_BUDGET', `maxAggregateToolCalls ${state.budget.maxAggregateToolCalls} exceeded.`);
  }
  // Only time with an active child spends the child wall window. Parent work
  // between delegations must not consume time reserved for child execution.
  if (subagentActiveWallMs(state, now) >= state.budget.maxAggregateWallMs) {
    throw new AppError('SUBAGENT_BUDGET', `maxAggregateWallMs ${state.budget.maxAggregateWallMs} exceeded.`);
  }
}

export type TurnProducer = {
  id: string;
  abort: (reason: AbortReason) => void;
  join: () => Promise<void>;
};

export interface AbortAndJoinOptions {
  graceMs?: number;
  forceAfterMs?: number;
  reason?: AbortReason;
}

export class TurnHandle {
  readonly answerSurfaces = new Set<string>();
  readonly sessionKey: string;
  readonly turnId: string;
  /** The owning workflow run. Tool-side outputs must never escape this run. */
  readonly runId: string | null;
  readonly generation: number;
  readonly startedAt: number;
  readonly abortController: AbortController;
  readonly subagentBudget: SubagentBudgetState;
  readonly policyBudget: PolicyBudgetState;
  /** Frozen runtime authority installed before any tool can execute. */
  runtimePlan: EffectiveRuntimePlan | null = null;
  taskPreparation: import('@shared/types/taskExecution').TaskExecutionPreparation | null = null;
  runtimeEpochs: import('../tasks/taskExecutionSchemas').TaskRuntimeEpoch[] = [];
  captureControl: import('./ApprovedCaptureController').ApprovedCaptureController | null = null;
  /** Before the first live operation on an already-open replay, observe and sign the user's entry once. */
  prepareCaptureControl: (() => Promise<void>) | null = null;
  /** Structured model-declared completion, populated only by turn_complete. */
  completionDeclaration: TurnCompletionDeclaration | null = null;
  /** Frozen domain preconditions (Mission report, capture restoration) as checklist items for one declaration. */
  completionReadinessGaps: CompletionReadinessGaps | null = null;
  /**
   * The closing review of an approved execution's own turn: a completed, partial or blocked declaration takes effect
   * only once it accepts. Null for every other turn, delegated children included.
   */
  closingReview: import('./ClosingReviewGate').ClosingReviewGate | null = null;
  /** This turn executes an approved plan and must not complete while delegated work remains active. */
  requiresApprovedGoalClosure = false;
  /** The outputs the approved plan's contract requires; completed needs a completed Task filling each one. */
  requiredOutputs: readonly import('@shared/types/taskExecution').CompletionRequirement[] = [];
  /** The root conversation's human messages: the intent every delegated turn is reviewed against. */
  reviewUserMessages: (() => readonly string[]) | null = null;
  /** Verifies a user-override messageId against durable session user messages, returning its text when valid. */
  verifyUserOverrideMessage: ((userMessageId: string) => string | null) | null = null;
  /** Lists eligible human-authored post-approval user messages that may authorize userOverride. */
  eligibleUserOverrideMessages: (() => Array<{ userMessageId: string; excerpt: string; createdAt: number }>) | null =
    null;
  /** What the host did for the model during a turn_complete call (joined delegations, a capture restore), told in its result. */
  private completionNotes: string[] = [];
  /** Current ordinary provider-loop budget, observed at the request boundary. */
  providerLoopBudget: { remaining: number; limit: number } | null = null;

  eventSink: TurnEventSink | null = null;
  deferredActivation: TurnDeferredActivation | null = null;
  pendingHandoff: PendingHandoff | null = null;
  /** Same-turn plan gate: Mission execute must match this hash and target. */
  approvedPlan: {
    toolCallId: string;
    hash: string;
    target: string;
    frozenUri: string;
    planId: string;
  } | null = null;
  agentSlotKey: string | null = null;

  private readonly producers = new Map<string, TurnProducer>();
  private aborted = false;
  private abortReason: AbortReason | null = null;
  private joinPromise: Promise<void> | null = null;
  private closed = false;
  private orphaned = false;
  private wallTimer: ReturnType<typeof setTimeout> | null = null;
  private detachParentSignal: (() => void) | null = null;

  constructor(input: {
    sessionKey: string;
    turnId: string;
    runId?: string | null;
    generation: number;
    parentSignal?: AbortSignal | null;
    subagentBudget?: SubagentBudgetState;
    policyBudget?: PolicyBudgetState;
  }) {
    this.sessionKey = input.sessionKey;
    this.turnId = input.turnId;
    this.runId = input.runId ?? null;
    this.generation = input.generation;
    this.startedAt = Date.now();
    this.abortController = new AbortController();
    this.subagentBudget = input.subagentBudget ?? createSubagentBudgetState();
    this.policyBudget = input.policyBudget ?? createPolicyBudgetState();
    assertPolicyWallTimeAllowed(this.policyBudget.maxWallTimeMs);
    const remainingWallMs = this.policyBudget.maxWallTimeMs - (Date.now() - this.policyBudget.wallStartedAt);
    if (remainingWallMs < 2_147_000_000) {
      this.wallTimer = setTimeout(
        () => {
          void this.abortAndJoin({ reason: 'timeout' });
        },
        Math.max(0, remainingWallMs),
      );
      this.wallTimer.unref();
    }

    if (input.parentSignal) {
      if (input.parentSignal.aborted) {
        this.abortController.abort();
        this.aborted = true;
        this.abortReason = 'parent_abort';
      } else {
        const parentSignal = input.parentSignal;
        const onParentAbort = (): void => {
          void this.abortAndJoin({ reason: 'parent_abort' });
        };
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
        this.detachParentSignal = () => parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private releaseTimers(): void {
    if (this.wallTimer) {
      clearTimeout(this.wallTimer);
      this.wallTimer = null;
    }
    this.detachParentSignal?.();
    this.detachParentSignal = null;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isAborted(): boolean {
    return this.aborted || this.abortController.signal.aborted;
  }

  get reason(): AbortReason | null {
    return this.abortReason;
  }

  /** True when a bounded abort could not confirm all producers stopped. */
  get isOrphaned(): boolean {
    return this.orphaned;
  }

  /** True when the handle has finished joining (or never needed join). */
  get isSettled(): boolean {
    return this.closed && this.producers.size === 0;
  }

  /** Resolves when orphaned/aborted producers have fully settled. */
  whenSettled(): Promise<void> {
    if (this.isSettled) return Promise.resolve();
    if (this.joinPromise) {
      return this.joinPromise.then(() => {
        // Orphan path may leave joinPromise resolved while background settle continues.
        if (this.isSettled) return;
        return this.waitUntilProducersEmpty();
      });
    }
    return this.waitUntilProducersEmpty();
  }

  private async waitUntilProducersEmpty(): Promise<void> {
    while (!this.isSettled) {
      const entries = Array.from(this.producers.entries());
      if (entries.length === 0) {
        this.closed = true;
        return;
      }
      await Promise.allSettled(
        entries.map(([, producer]) =>
          producer.join().then(
            () => undefined,
            () => undefined,
          ),
        ),
      );
      // Joins may settle without unregister callbacks; drop settled entries so
      // Orphaned → Settled remains reachable after endTurn() close().
      for (const [id] of entries) {
        this.producers.delete(id);
      }
      this.closed = true;
    }
  }

  /** True when this handle is still the active generation for late-write guards. */
  isLive(expectedGeneration: number): boolean {
    return !this.closed && this.generation === expectedGeneration && !this.aborted;
  }

  /**
   * Emit an event only if the turn is still live (generation token guard).
   * Returns false when the write was dropped as late.
   */
  emitEvent(event: AgentEvent, expectedGeneration?: number): boolean {
    if (this.closed) return false;
    if (expectedGeneration != null && expectedGeneration !== this.generation) return false;
    if (this.aborted) return false;
    this.eventSink?.onEvent?.(event);
    return true;
  }

  noteCompletionAction(note: string): void {
    this.completionNotes.push(note);
  }

  takeCompletionNotes(): string[] {
    return this.completionNotes.splice(0);
  }

  /** Resolves once every producer registered now has finished; unlike abortAndJoin it stops none of them. */
  async joinProducers(): Promise<void> {
    await Promise.allSettled(Array.from(this.producers.values(), (producer) => producer.join()));
  }

  registerProducer(producer: TurnProducer): () => void {
    // Closed handles (including orphaned handles closed by endTurn) reject
    // further registration so settle cannot be blocked by late producers.
    if (this.closed) {
      try {
        producer.abort(this.abortReason ?? 'unknown');
      } catch {
        // ignore
      }
      void producer.join().catch(() => undefined);
      return () => undefined;
    }
    this.producers.set(producer.id, producer);
    if (this.aborted || this.orphaned) {
      try {
        producer.abort(this.abortReason ?? 'unknown');
      } catch {
        // ignore
      }
    }
    return () => {
      this.producers.delete(producer.id);
    };
  }

  /** Abort only a named child; the owning turn and its budget remain live. */
  async abortProducerForRecovery(id: string): Promise<boolean> {
    if (!this.isLive(this.generation)) throw new AppError('RDC_TURN_NOT_ACTIVE');
    const producer = this.producers.get(id);
    if (!producer) return false;
    producer.abort('replay_recovery');
    await producer.join();
    return true;
  }

  async abortAndJoin(options: AbortAndJoinOptions = {}): Promise<void> {
    const reason = options.reason ?? 'unknown';
    if (!this.aborted) {
      this.aborted = true;
      this.abortReason = reason;
      try {
        this.abortController.abort();
      } catch {
        // ignore
      }
      for (const producer of this.producers.values()) {
        try {
          producer.abort(reason);
        } catch {
          // ignore individual producer abort failures
        }
      }
    }

    if (this.joinPromise) return this.joinPromise;

    const graceMs = options.graceMs ?? 1_500;
    const forceAfterMs = options.forceAfterMs ?? 5_000;

    this.joinPromise = (async () => {
      const trackedJoins = new Map<string, Promise<void>>();

      const trackAndAbortCurrent = (): void => {
        for (const [id, producer] of this.producers.entries()) {
          if (trackedJoins.has(id)) continue;
          try {
            producer.abort(reason);
          } catch {
            // ignore
          }
          trackedJoins.set(
            id,
            producer.join().then(
              () => undefined,
              () => undefined,
            ),
          );
        }
      };

      /** Wait until every known producer join settles and no late producers remain untracked. */
      const joinUntilStable = async (): Promise<void> => {
        for (;;) {
          trackAndAbortCurrent();
          const pending = Array.from(trackedJoins.values());
          if (pending.length === 0) {
            return;
          }
          await Promise.allSettled(pending);
          let hasUntracked = false;
          for (const id of this.producers.keys()) {
            if (!trackedJoins.has(id)) {
              hasUntracked = true;
              break;
            }
          }
          if (!hasUntracked) {
            return;
          }
        }
      };

      const waitFor = async (durationMs: number): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settled = joinUntilStable().then(() => true);
        const result = await Promise.race([
          settled,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), Math.max(0, durationMs));
            timer.unref();
          }),
        ]);
        clearTimeout(timer);
        return result;
      };

      if (await waitFor(graceMs)) {
        this.closed = true;
        this.producers.clear();
        this.releaseTimers();
        return;
      }

      // Escalate once the graceful window is exhausted.
      trackAndAbortCurrent();
      if (await waitFor(forceAfterMs)) {
        this.closed = true;
        this.producers.clear();
        this.releaseTimers();
        return;
      }

      // Do not announce a clean close until producers settle.
      // Always clear producers when the background join finishes — endTurn may
      // have already set closed=true while retaining the orphan for Settled.
      this.orphaned = true;
      void joinUntilStable().then(() => {
        this.closed = true;
        this.producers.clear();
        this.releaseTimers();
      });
    })();

    return this.joinPromise;
  }

  close(): void {
    this.closed = true;
    this.releaseTimers();
    this.eventSink = null;
    this.deferredActivation = null;
  }
}

interface BeginTurnInput {
  sessionKey: string;
  turnId: string;
  runId?: string | null;
  parentSignal?: AbortSignal | null;
  eventSink?: TurnEventSink | null;
  subagentBudget?: SubagentBudgetState;
  policyBudget?: PolicyBudgetState;
}

export class TurnCoordinator {
  private readonly activeBySession = new Map<string, TurnHandle>();
  /** Orphaned handles retained until producers fully settle. */
  private readonly orphanedBySession = new Map<string, TurnHandle>();
  private generationSeq = 0;
  /** Begins for one session run one after another, so two concurrent sends cannot both become the active turn. */
  private readonly beginQueue = new Map<string, Promise<unknown>>();

  getActive(sessionKey: string): TurnHandle | null {
    return this.activeBySession.get(sessionKey) ?? null;
  }

  getOrphaned(sessionKey: string): TurnHandle | null {
    return this.orphanedBySession.get(sessionKey) ?? null;
  }

  /** Whether any turn may still make a request: an active one, or an orphan whose producers have not settled. */
  hasLiveTurns(): boolean {
    return this.activeBySession.size > 0 || [...this.orphanedBySession.values()].some((handle) => !handle.isSettled);
  }

  /** Begin a turn for a session; aborts any previous active turn for that session. */
  beginTurn(input: BeginTurnInput): Promise<TurnHandle> {
    const begin = () => this.beginTurnNow(input);
    const previous = this.beginQueue.get(input.sessionKey) ?? Promise.resolve();
    // The previous begin's outcome belongs to its own caller; this one starts after it settles either way.
    const next = previous.then(begin, begin);
    this.beginQueue.set(input.sessionKey, next);
    const release = () => {
      if (this.beginQueue.get(input.sessionKey) === next) this.beginQueue.delete(input.sessionKey);
    };
    next.then(release, release);
    return next;
  }

  private async beginTurnNow(input: BeginTurnInput): Promise<TurnHandle> {
    const orphaned = this.orphanedBySession.get(input.sessionKey);
    if (orphaned && !orphaned.isSettled) {
      throw new AppError(
        'TURN_ORPHANED',
        `session ${input.sessionKey} still has an orphaned turn (${orphaned.turnId}) awaiting producer settlement.`,
      );
    }
    if (orphaned && orphaned.isSettled) {
      this.orphanedBySession.delete(input.sessionKey);
    }

    const previous = this.activeBySession.get(input.sessionKey);
    if (previous) {
      await previous.abortAndJoin({ reason: 'edit_resend', graceMs: 500, forceAfterMs: 2_000 });
      if (previous.isOrphaned && !previous.isSettled) {
        this.retainOrphan(previous);
        throw new AppError(
          'TURN_ORPHANED',
          `session ${input.sessionKey} previous turn (${previous.turnId}) is orphaned and not settled.`,
        );
      }
      if (this.activeBySession.get(input.sessionKey) === previous) {
        this.activeBySession.delete(input.sessionKey);
      }
    }
    this.generationSeq += 1;
    const handle = new TurnHandle({
      sessionKey: input.sessionKey,
      turnId: input.turnId,
      runId: input.runId,
      generation: this.generationSeq,
      parentSignal: input.parentSignal,
      subagentBudget: input.subagentBudget,
      policyBudget: input.policyBudget,
    });
    if (input.eventSink) {
      handle.eventSink = input.eventSink;
    }
    this.activeBySession.set(input.sessionKey, handle);
    return handle;
  }

  private retainOrphan(handle: TurnHandle): void {
    this.orphanedBySession.set(handle.sessionKey, handle);
    this.activeBySession.delete(handle.sessionKey);
    void handle.whenSettled().then(() => {
      if (this.orphanedBySession.get(handle.sessionKey) === handle) {
        this.orphanedBySession.delete(handle.sessionKey);
      }
    });
  }

  /** End turn if it is still the active generation. */
  endTurn(handle: TurnHandle): void {
    if (handle.isOrphaned && !handle.isSettled) {
      this.retainOrphan(handle);
      handle.close();
      return;
    }
    const current = this.activeBySession.get(handle.sessionKey);
    if (current === handle) {
      this.activeBySession.delete(handle.sessionKey);
    }
    handle.close();
  }

  async abortSession(sessionKey: string, reason: AbortReason = 'user_stop'): Promise<void> {
    const handle = this.activeBySession.get(sessionKey);
    if (!handle) return;
    await handle.abortAndJoin({ reason });
    if (handle.isOrphaned && !handle.isSettled) {
      this.retainOrphan(handle);
      return;
    }
    // A turn begun while this one was stopping is the session's active turn now; only the aborted handle leaves.
    if (this.activeBySession.get(sessionKey) === handle) this.activeBySession.delete(sessionKey);
  }

  async abortAll(reason: AbortReason = 'app_shutdown'): Promise<void> {
    const handles = Array.from(this.activeBySession.values());
    this.activeBySession.clear();
    await Promise.allSettled(
      handles.map(async (h) => {
        await h.abortAndJoin({ reason });
        if (h.isOrphaned && !h.isSettled) {
          this.retainOrphan(h);
        }
      }),
    );
  }
}

export const turnCoordinator = new TurnCoordinator();
