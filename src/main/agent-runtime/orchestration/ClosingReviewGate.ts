import { AppError } from '@shared/errors/appError';
import { charsToTokens } from '@shared/utils/tokens';
import { VERDICT_CORRECTION_MAX_CHARS, verdictInputBudget } from '../prompt/VerdictRequest';
import {
  buildClosingReviewMaterials,
  closingProgressKey,
  closingReviewSources,
  closingWorkKey,
  readClosingAgreement,
  readClosingWorkIndex,
  type ClosingAgreement,
  type ClosingReviewMaterials,
  type ClosingReviewSources,
  type ClosingReviewSubject,
  type ClosingWorkIndex,
  type ClosingWorkTarget,
  type PreviousClosingVerdict,
} from './ClosingReviewMaterials';
import {
  CLOSING_REVIEW_INPUT_CAP_TOKENS,
  CLOSING_REVIEW_MAX_TOKENS,
  CLOSING_REVIEW_RULES,
  ClosingReviewCycleError,
  closingReviewCorrection,
  type ClosingReviewVerdict,
} from './ClosingReviewRuntime';
import type { ClosingReviewDetails } from '@shared/types/closingReview';
import type { ReadyReviewRoute, ReviewRouteLoader } from './ReviewRoutes';
import type { CompletionGap } from './TurnCompletionChecklist';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

type Disposition = TurnCompletionDeclaration['disposition'];
const REVIEWED: ReadonlySet<Disposition> = new Set(['completed', 'partial', 'blocked']);
/**
 * Rejections in a row with no progress between them (`closingProgressKey`), reused verdicts included, after which the
 * turn stops investigating and hands the result to the user with the plan open. The first rejection is never one.
 */
export const CLOSING_REVIEW_STALL_LIMIT = 2;
/**
 * Fresh rejections asking for more investigation or a corrected disposition in one turn, progress or not: a backstop
 * against a review that keeps raising new requests (ask_user and reused verdicts are not counted).
 */
export const CLOSING_REVIEW_REJECTION_LIMIT = 8;
/** How often one named completion check may stay unmet across declarations that fixed none of the named items. */
export const CLOSING_CHECK_STALL_LIMIT = 2;

/** What the investigator reads once the turn has paused for the user. */
export const CLOSING_PAUSE_INSTRUCTION =
  'Completion has not taken effect repeatedly in this turn, so the investigation pauses here for the user. Write the single final reply now: give the result as it stands, say plainly that it was not accepted and why, state what remains, and name the first place in the project to check next. If the capture is not back at its entry position, say so. The approved plan stays open. If the user gives a new decision to accept the work as it stands before this turn ends, act on it and submit partial delivery with userOverride; do not resume the investigation.';

/** What `turn_complete` returns for one reviewed declaration: whether it took effect, the model's text, the details. */
export interface ClosingReviewDecision {
  accepted: boolean;
  text: string;
  details: ClosingReviewDetails;
}

/** The closing review of one approved execution's turn: it decides when a declaration may take effect. */
export interface ClosingReviewGate {
  reviews(disposition: Disposition): boolean;
  decide(
    declaration: TurnCompletionDeclaration,
    toolCallId: string,
    signal: AbortSignal,
  ): Promise<ClosingReviewDecision>;
  /** A declaration the review does not judge (budget_paused) replaces whatever was pending. */
  noteUnreviewedDeclaration(): void;
  /** What the turn still owes because of the last verdict, for a reply written without a new declaration. */
  pendingObligation(): string | undefined;
  /** Whether the accepted declaration still describes the work as it stands. */
  acceptedIsCurrent(): Promise<boolean>;
  /** A host-verified change (a restored capture position) makes the same work worth one fresh review. */
  noteConditionsChanged(): void;
  /** Declarations stopped taking effect too often: the turn ends with a reply that says so, the plan stays open. */
  readonly pausedForUser: boolean;
  /** Why the turn paused and what the investigator writes now; meaningful once pausedForUser is true. */
  pauseNotice(): string;
  /** True when the turn has already paused; a verified new user decision in `userOverride` resumes it. */
  noteDeclaration(userOverride?: TurnCompletionDeclaration['userOverride']): boolean;
  /**
   * The completion checks refused a reviewed declaration with these items. An item named last time and still unmet,
   * when none of the named items was fixed, counts one stall; true once the turn has paused for the user.
   */
  noteRefusedDeclaration(gaps: readonly CompletionGap[]): boolean;
  /** A failure the turn cannot recover from; the tool result that reported it ends the turn. */
  readonly terminalFailure: { toolCallId: string; error: AppError } | null;
}

/** Runs one review cycle for prepared materials; the default leases the frozen route and retries per the policy. */
export type ClosingReviewRunner = (input: {
  route: ReadyReviewRoute;
  agreement: ClosingAgreement;
  materials: ClosingReviewMaterials;
  /** Why the previous cycle's last reply was refused. */
  correction?: string;
  signal: AbortSignal;
}) => Promise<ClosingReviewVerdict>;

const actionKindLabel: Record<NonNullable<ClosingReviewVerdict['action']>['kind'], string> = {
  investigate: 'investigate',
  ask_user: 'ask the user',
  correct_disposition: 'correct the disposition',
};

function referencesLine(verdict: ClosingReviewVerdict): string {
  const refs = verdict.action?.refs ?? [];
  return refs.length ? `\nReferences: ${refs.map((ref) => `${ref.uri} (SHA-256 ${ref.hash})`).join('; ')}` : '';
}

function budgetNote(budget: ReturnType<ClosingReviewSubject['budget']>): string {
  const left = budget.providerRequestsLeft;
  const toolCallsSpent = budget.maxToolCalls !== null && budget.toolCalls >= budget.maxToolCalls;
  if (toolCallsSpent)
    return '\nThe tool-call limit is reached. If the action needs tools, write a Checkpoint naming it in unresolvedFrontier and declare budget_paused with it as resumeWhen.';
  if (left === null || left > 5) return '';
  if (left - 1 <= 1)
    return '\nNo request with tools remains in this turn; it will stop at its limit with the approved plan open.';
  return `\n${left - 1} model requests remain in this turn (the last is text-only). If that is not enough for the action, write a Checkpoint naming it in unresolvedFrontier and declare budget_paused with it as resumeWhen.`;
}

function materialsFailure(error: unknown): AppError {
  return error instanceof AppError && error.code.startsWith('CLOSING_REVIEW_')
    ? error
    : new AppError('CLOSING_REVIEW_MATERIALS_UNAVAILABLE', error instanceof Error ? error.message : String(error), {
        cause: error,
      });
}

function verdictDetails(verdict: ClosingReviewVerdict, reused: boolean): ClosingReviewDetails {
  return {
    verdict: verdict.verdict,
    basis: verdict.basis,
    ...(verdict.action ? { action: { kind: verdict.action.kind, instruction: verdict.action.instruction } } : {}),
    reused,
  };
}

/** The tool result text the investigator reads for one verdict; the exact references travel only here. */
function verdictText(
  disposition: Disposition,
  verdict: ClosingReviewVerdict,
  reused: boolean,
  budget: ReturnType<ClosingReviewSubject['budget']>,
): string {
  const reusedLine = reused ? '\nThis verdict was given earlier for the same declaration and unchanged work.' : '';
  if (!verdict.action)
    return `Turn completion accepted: ${disposition}.\n${verdict.basis}${reusedLine}\nWrite the single final reply now.`;
  return `Turn completion not accepted: ${disposition}. The declaration is not in effect.\n${verdict.basis}\nNext action (${actionKindLabel[verdict.action.kind]}): ${verdict.action.instruction}${decidesLine(verdict)}${referencesLine(verdict)}${reusedLine}${budgetNote(budget)}\nDo this in the current turn, then call turn_complete again; do not write the final reply yet.`;
}

/** What a requested check decides: the result that would change a stated conclusion or the user's next step. */
const decidesLine = (verdict: ClosingReviewVerdict) =>
  verdict.action?.decides ? `\nWhat it decides: ${verdict.action.decides}` : '';

/** The verdict that pauses the turn: its basis and action, then why the turn pauses and the instruction to report. */
function pausedText(disposition: Disposition, verdict: ClosingReviewVerdict, notice: string): string {
  return `Turn completion not accepted: ${disposition}.\n${verdict.basis}\nIts last requested action (${actionKindLabel[verdict.action?.kind ?? 'investigate']}): ${verdict.action?.instruction ?? ''}${decidesLine(verdict)}${referencesLine(verdict)}\n${notice}`;
}

function stallCause(stalled: readonly CompletionGap[]): string {
  const items = stalled.map((gap) => `[${gap.id}] (${gap.reason})`).join('; ');
  return `The completion check ${items} stayed unmet after being named ${CLOSING_CHECK_STALL_LIMIT} times without any named item being fixed.`;
}

const STALL_CAUSE = `The closing review rejected the declaration ${CLOSING_REVIEW_STALL_LIMIT} times in a row with no new record, receipt, Task result or user message in between.`;
const REJECTION_CAUSE = `The closing review asked for more work ${CLOSING_REVIEW_REJECTION_LIMIT} times in this turn.`;

const CONTEXT_LIMIT_CODE = 'CLOSING_REVIEW_CONTEXT_LIMIT';

function unavailableText(disposition: Disposition, failure: AppError, attempts: number, final: boolean): string {
  if (final)
    return `Turn completion not accepted: ${disposition}. The closing review could not finish after ${attempts} attempt(s) (${failure.message}); this is not a rejection. The turn stops now; the approved plan stays open and the work is kept.`;
  return `Turn completion not accepted: ${disposition}. The closing review could not read this declaration: its materials do not fit the review's context (${failure.code}); this is not a rejection and the declaration is not in effect. A shorter declaration may pass: shorten result.summary, the unresolved items and the evidenceRefs, then call turn_complete again. If it fails again, the turn stops with the approved plan open.`;
}

function pendingText(pending: PendingVerdict): string {
  if ('unavailable' in pending)
    return `# Closing Review Incomplete\nThe last declaration did not take effect because its materials did not fit the closing review's context (${pending.unavailable.code}). Call turn_complete again with a shorter declaration (a shorter result.summary, fewer unresolved items and evidenceRefs) before the final reply.`;
  const { verdict, disposition } = pending;
  return `# Closing Review Pending\nThe closing review did not accept the ${disposition} declaration: ${verdict.basis}\nNext action: ${verdict.action?.instruction ?? ''}${decidesLine(verdict)}${referencesLine(verdict)}\nDo it in this turn, then call turn_complete again before the final reply.`;
}

type PendingVerdict = { disposition: Disposition; verdict: ClosingReviewVerdict } | { unavailable: AppError };

/** What a rejection was given for: the investigation's durable state and the disposition it judged. */
interface RejectionState {
  progress: string;
  disposition: Disposition;
}

/** A checklist item as named: the same check naming different records is a different item, so fixing one is progress. */
const namedGapKey = (gap: CompletionGap) => `${gap.id}\u0000${gap.reason}`;

/**
 * The turn's closing budgets count standing still, not attempts. The program checklist counts stalls: a refusal that
 * fixed none of the items the last one named adds one to each still-unmet named item. The review counts rejections
 * with no progress since the previous one; complying with a disposition correction is progress. A backstop counts the
 * review's fresh requests for more work, so a review that keeps raising new ones ends too. Any limit pauses the turn
 * for the user with the cause stated first.
 */
function createClosingConvergence(readUserMessages: () => readonly string[]) {
  let rejections = 0;
  let reviewStalls = 0;
  let lastRejection: RejectionState | null = null;
  /** The checklist items the last refusal named, by check and named content; empty once a declaration passed. */
  let named: ReadonlySet<string> = new Set();
  const stalls = new Map<string, number>();
  let paused: { cause: string; userMessageCount: number } | null = null;
  const pause = (cause: string) => {
    paused ??= { cause, userMessageCount: readUserMessages().length };
  };
  const progressed = (state: RejectionState) =>
    !lastRejection || lastRejection.progress !== state.progress || lastRejection.disposition !== state.disposition;
  return {
    paused: () => paused !== null,
    pauseNotice: () => `${paused?.cause ?? ''}\n${CLOSING_PAUSE_INSTRUCTION}`.trim(),
    noteDeclaration: (override?: TurnCompletionDeclaration['userOverride']) => {
      if (paused) {
        const quoted = override?.verifiedUserMessage;
        if (!quoted || !readUserMessages().slice(paused.userMessageCount).includes(quoted)) return true;
        paused = null;
        rejections = 0;
        reviewStalls = 0;
        lastRejection = null;
        named = new Set();
        stalls.clear();
      }
      return false;
    },
    /** The declaration passed the checklist, so nothing it named is still outstanding. */
    notePassed: () => {
      named = new Set();
    },
    /** One verdict, fresh or reused; an acceptance answers whatever was asked before. True once the turn paused. */
    noteVerdict: (verdict: ClosingReviewVerdict, reused: boolean, state: RejectionState) => {
      if (verdict.verdict === 'accept') {
        reviewStalls = 0;
        lastRejection = null;
        return false;
      }
      reviewStalls = progressed(state) ? 0 : reviewStalls + 1;
      lastRejection = state;
      const kind = verdict.action?.kind;
      if (!reused && (kind === 'investigate' || kind === 'correct_disposition')) rejections += 1;
      if (reviewStalls >= CLOSING_REVIEW_STALL_LIMIT) pause(STALL_CAUSE);
      if (rejections >= CLOSING_REVIEW_REJECTION_LIMIT) pause(REJECTION_CAUSE);
      return paused !== null;
    },
    noteRefusal: (gaps: readonly CompletionGap[]) => {
      const unmet = gaps.filter((gap) => !gap.pendingOn);
      const current = new Set(unmet.map(namedGapKey));
      const fixedOne = named.size === 0 || [...named].some((key) => !current.has(key));
      const stalled = fixedOne
        ? []
        : unmet.filter((gap) => {
            const key = namedGapKey(gap);
            if (!named.has(key)) return false;
            const count = (stalls.get(key) ?? 0) + 1;
            stalls.set(key, count);
            return count >= CLOSING_CHECK_STALL_LIMIT;
          });
      named = current;
      if (stalled.length) pause(stallCause(stalled));
      return paused !== null;
    },
  };
}

function workTargetOf(declaration: TurnCompletionDeclaration): ClosingWorkTarget {
  return {
    disposition: declaration.disposition,
    userOverride: declaration.userOverride,
    result: declaration.result,
  };
}

function closingAgreementReader(subject: ClosingReviewSubject, sources: ClosingReviewSources) {
  let cached: ClosingAgreement | undefined;
  let previous: readonly string[] = [];
  return (messages: readonly string[]) => {
    if (
      !cached ||
      messages.length !== previous.length ||
      messages.some((message, index) => message !== previous[index])
    ) {
      cached = readClosingAgreement(subject, sources, messages);
      previous = messages;
    }
    return cached;
  };
}

interface ReviewContext {
  subject: ClosingReviewSubject;
  loadRoute: ReviewRouteLoader;
  runReview: ClosingReviewRunner;
  sources: ClosingReviewSources;
  readAgreement: (messages: readonly string[]) => ClosingAgreement;
  previous: ReadonlyArray<PreviousClosingVerdict & { key: string }>;
  correction?: string;
}

/** One review of materials for this work state; cancellation propagates, a spent or final cycle is reported. */
async function reviewOnce(
  context: ReviewContext,
  declaration: TurnCompletionDeclaration,
  index: ClosingWorkIndex,
  signal: AbortSignal,
) {
  const { subject } = context;
  const route = await requireClosingRoute(context.loadRoute, signal);
  const agreement = context.readAgreement(index.userMessages);
  const completedGaps =
    declaration.disposition === 'completed' ? [] : ((await subject.previewCompletedGaps?.(declaration)) ?? []);
  const budgetTokens =
    verdictInputBudget(route.requestPlan, CLOSING_REVIEW_INPUT_CAP_TOKENS, CLOSING_REVIEW_MAX_TOKENS) -
    charsToTokens(CLOSING_REVIEW_RULES.length + agreement.content.length + VERDICT_CORRECTION_MAX_CHARS);
  const materials = buildClosingReviewMaterials({
    subject,
    agreement,
    index,
    declaration,
    completedGaps,
    previousVerdicts: context.previous.map(({ key: _key, ...rest }) => rest),
    budgetTokens,
  });
  const { correction } = context;
  return context.runReview({ route, agreement, materials, ...(correction ? { correction } : {}), signal });
}

async function requireClosingRoute(loadRoute: ReviewRouteLoader, signal: AbortSignal): Promise<ReadyReviewRoute> {
  const route = await loadRoute(signal);
  if (route.status === 'unavailable') throw new AppError('CLOSING_REVIEW_ROUTE_UNAVAILABLE', route.reason);
  return route;
}

export function createClosingReviewGate(input: {
  subject: ClosingReviewSubject;
  loadRoute: ReviewRouteLoader;
  runReview: ClosingReviewRunner;
  /** False once the turn is aborted, superseded or handed off; a verdict that arrives after that is discarded. */
  isCurrent: () => boolean;
  /** Throws when the approved plan changed since this execution started. */
  assertExecutionCurrent: () => void;
  sources?: ClosingReviewSources;
}): ClosingReviewGate {
  const { subject } = input;
  const sources = input.sources ?? closingReviewSources;
  const cache = new Map<string, ClosingReviewVerdict>();
  const previous: Array<PreviousClosingVerdict & { key: string }> = [];
  let conditionsVersion = 0;
  const readAgreement = closingAgreementReader(subject, sources);
  let accepted: { key: string; target: ClosingWorkTarget } | null = null;
  let pending: PendingVerdict | null = null;
  let failedCycles = 0;
  const convergence = createClosingConvergence(subject.userMessages);
  let terminalFailure: ClosingReviewGate['terminalFailure'] = null;

  const workKey = async (target: ClosingWorkTarget) =>
    closingWorkKey(await readClosingWorkIndex(subject, conditionsVersion, sources), target);

  /** The verdict takes effect: it is remembered for this work state and shapes what the turn still owes. */
  const apply = (
    declaration: TurnCompletionDeclaration,
    key: string,
    verdict: ClosingReviewVerdict,
    reused: boolean,
    progress: string,
  ) => {
    if (!reused) {
      cache.set(key, verdict);
      for (const earlier of previous) earlier.workChangedSince ||= earlier.key !== key;
      previous.push({
        key,
        ...verdictDetails(verdict, false),
        disposition: declaration.disposition,
        workChangedSince: false,
      });
      failedCycles = 0;
    }
    accepted = verdict.verdict === 'accept' ? { key, target: workTargetOf(declaration) } : null;
    if (convergence.noteVerdict(verdict, reused, { progress, disposition: declaration.disposition })) {
      pending = null;
      return {
        accepted: false,
        details: verdictDetails(verdict, reused),
        text: pausedText(declaration.disposition, verdict, convergence.pauseNotice()),
      };
    }
    pending = verdict.verdict === 'reject' ? { disposition: declaration.disposition, verdict } : null;
    return {
      accepted: verdict.verdict === 'accept',
      details: verdictDetails(verdict, reused),
      text: verdictText(declaration.disposition, verdict, reused, subject.budget()),
    };
  };

  const unavailable = (
    declaration: TurnCompletionDeclaration,
    failure: AppError,
    attempts: number,
    toolCallId: string,
    final: boolean,
  ): ClosingReviewDecision => {
    if (final) terminalFailure = { toolCallId, error: failure };
    pending = final ? null : { unavailable: failure };
    return {
      accepted: false,
      details: { verdict: 'unavailable', reused: false, errorCode: failure.code },
      text: unavailableText(declaration.disposition, failure, attempts, final),
    };
  };

  return {
    reviews: (disposition) => REVIEWED.has(disposition),
    get terminalFailure() {
      return terminalFailure;
    },
    get pausedForUser() {
      return convergence.paused();
    },
    pauseNotice: convergence.pauseNotice,
    noteDeclaration: convergence.noteDeclaration,
    noteRefusedDeclaration: convergence.noteRefusal,
    noteUnreviewedDeclaration: () => {
      accepted = null;
      pending = null;
    },
    noteConditionsChanged: () => {
      conditionsVersion += 1;
    },
    pendingObligation: () => (terminalFailure || !pending ? undefined : pendingText(pending)),
    acceptedIsCurrent: async () => {
      if (!accepted) return false;
      try {
        return (await workKey(accepted.target)) === accepted.key;
      } catch {
        return false;
      }
    },
    decide: async (declaration, toolCallId, signal) => {
      accepted = null;
      convergence.notePassed();
      // The turn may stop, be superseded or hand off during any await; a verdict for it then no longer applies.
      const stillCurrent = () => !signal.aborted && input.isCurrent();
      let index: ClosingWorkIndex;
      let key: string;
      let progress: string;
      try {
        index = await readClosingWorkIndex(subject, conditionsVersion, sources);
        key = closingWorkKey(index, declaration);
        progress = closingProgressKey(index);
      } catch (error) {
        return unavailable(declaration, materialsFailure(error), 0, toolCallId, true);
      }
      if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.');
      const cached = cache.get(key);
      if (cached) return apply(declaration, key, cached, true, progress);
      let verdict: ClosingReviewVerdict | undefined;
      let correction: string | undefined;
      // A review cycle that spent its retries without a verdict is run once more here, not handed back to the model.
      for (let cycle = 0; !verdict; cycle += 1) {
        try {
          verdict = await reviewOnce(
            { ...input, sources, readAgreement, previous, correction },
            declaration,
            index,
            signal,
          );
        } catch (error) {
          if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.', { cause: error });
          const cycleError = error instanceof ClosingReviewCycleError ? error : null;
          const failure = cycleError?.failure ?? materialsFailure(error);
          if (failure.code === CONTEXT_LIMIT_CODE) {
            // Only the model can change this: a shorter declaration, once; a second time the turn stops.
            const final = failedCycles >= 1;
            failedCycles += 1;
            return unavailable(declaration, failure, cycleError?.attempts ?? 0, toolCallId, final);
          }
          if (cycleError?.exhausted && cycle === 0) {
            correction = closingReviewCorrection(failure);
            continue;
          }
          return unavailable(declaration, failure, cycleError?.attempts ?? 0, toolCallId, true);
        }
      }
      if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.');
      input.assertExecutionCurrent();
      return apply(declaration, key, verdict, false, progress);
    },
  };
}
