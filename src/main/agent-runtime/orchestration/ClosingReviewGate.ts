import { AppError } from '@shared/errors/appError';
import { charsToTokens } from '@shared/utils/tokens';
import { verdictInputBudget } from '../prompt/VerdictRequest';
import {
  buildClosingReviewMaterials,
  closingReviewSources,
  closingWorkKey,
  readClosingAgreement,
  readClosingWorkIndex,
  type ClosingAgreement,
  type ClosingReviewMaterials,
  type ClosingReviewSources,
  type ClosingReviewSubject,
  type ClosingWorkIndex,
  type PreviousClosingVerdict,
} from './ClosingReviewMaterials';
import {
  CLOSING_REVIEW_INPUT_CAP_TOKENS,
  CLOSING_REVIEW_MAX_TOKENS,
  CLOSING_REVIEW_RULES,
  ClosingReviewCycleError,
  type ClosingReviewVerdict,
} from './ClosingReviewRuntime';
import type { ClosingReviewDetails } from '@shared/types/closingReview';
import type { ReadyReviewRoute } from './ReviewRoutes';
import type { TurnCompletionDeclaration } from './TurnCoordinator';

type Disposition = TurnCompletionDeclaration['disposition'];
const REVIEWED: ReadonlySet<Disposition> = new Set(['completed', 'partial', 'blocked']);
/** Fresh rejections after which the turn stops investigating and hands the result to the user with the plan open. */
export const CLOSING_REVIEW_REJECTION_LIMIT = 3;
/** Reviewed declarations that did not take effect, refused by the completion checks or rejected, before the same. */
export const CLOSING_DECLARATION_REFUSAL_LIMIT = 5;

/** What the investigator reads once the turn has paused for the user. */
export const CLOSING_PAUSE_INSTRUCTION =
  'Completion has not taken effect repeatedly in this turn, so the investigation pauses here for the user. Do not investigate further and do not call turn_complete again. Write the single final reply now: give the result as it stands, say plainly that it was not accepted and why, and state what remains so the user can decide whether to continue. If the capture is not back at its entry position, say so; the user can restore it from Capture. The approved plan stays open.';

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
  /** A declaration the review does not judge (budget_paused, cancelled) replaces whatever was pending. */
  noteUnreviewedDeclaration(): void;
  /** What the turn still owes because of the last verdict, for a reply written without a new declaration. */
  pendingObligation(): string | undefined;
  /** Whether the accepted declaration still describes the work as it stands. */
  acceptedIsCurrent(): Promise<boolean>;
  /** A host-verified change (a restored capture position) makes the same work worth one fresh review. */
  noteConditionsChanged(): void;
  /** Declarations stopped taking effect too often: the turn ends with a reply that says so, the plan stays open. */
  readonly pausedForUser: boolean;
  /** A reviewed declaration the completion checks refused; true once the turn has paused for the user. */
  noteRefusedDeclaration(): boolean;
  /** A failure the turn cannot recover from; the tool result that reported it ends the turn. */
  readonly terminalFailure: { toolCallId: string; error: AppError } | null;
}

/** Runs one review cycle for prepared materials; the default leases the frozen route and retries per the policy. */
export type ClosingReviewRunner = (input: {
  agreement: ClosingAgreement;
  materials: ClosingReviewMaterials;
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
  return `Turn completion not accepted: ${disposition}. The declaration is not in effect.\n${verdict.basis}\nNext action (${actionKindLabel[verdict.action.kind]}): ${verdict.action.instruction}${referencesLine(verdict)}${reusedLine}${budgetNote(budget)}\nDo this in the current turn, then call turn_complete again; do not write the final reply yet.`;
}

/** The verdict that pauses the turn: its basis and action, then the instruction to stop and report. */
function pausedText(disposition: Disposition, verdict: ClosingReviewVerdict): string {
  return `Turn completion not accepted: ${disposition}.\n${verdict.basis}\nIts last requested action (${actionKindLabel[verdict.action?.kind ?? 'investigate']}): ${verdict.action?.instruction ?? ''}${referencesLine(verdict)}\n${CLOSING_PAUSE_INSTRUCTION}`;
}

function unavailableText(disposition: Disposition, failure: AppError, attempts: number, final: boolean): string {
  return final
    ? `Turn completion not accepted: ${disposition}. The closing review could not finish (${failure.code}, ${attempts} attempt(s)); this is not a rejection. The turn stops now; the approved plan stays open and the work is kept.`
    : `Turn completion not accepted: ${disposition}. The closing review did not finish (${failure.code}, ${attempts} attempts); this is not a rejection and the declaration is not in effect. Call turn_complete once more to retry the review; if it fails again, the turn stops with the approved plan open.`;
}

function pendingText(pending: PendingVerdict): string {
  if ('unavailable' in pending)
    return `# Closing Review Incomplete\nThe last declaration did not take effect because the closing review could not finish (${pending.unavailable.code}). Call turn_complete once more to retry it before the final reply.`;
  const { verdict, disposition } = pending;
  return `# Closing Review Pending\nThe closing review did not accept the ${disposition} declaration: ${verdict.basis}\nNext action: ${verdict.action?.instruction ?? ''}${referencesLine(verdict)}\nDo it in this turn, then call turn_complete again before the final reply.`;
}

type PendingVerdict = { disposition: Disposition; verdict: ClosingReviewVerdict } | { unavailable: AppError };

export function createClosingReviewGate(input: {
  subject: ClosingReviewSubject;
  route: ReadyReviewRoute;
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
  let agreement: ClosingAgreement | null = null;
  let accepted: { key: string; disposition: Disposition } | null = null;
  let pending: PendingVerdict | null = null;
  let failedCycles = 0;
  let rejections = 0;
  let refusals = 0;
  let paused = false;
  const refuse = (rejected: boolean) => {
    refusals += 1;
    if (rejected) rejections += 1;
    paused ||= rejections >= CLOSING_REVIEW_REJECTION_LIMIT || refusals >= CLOSING_DECLARATION_REFUSAL_LIMIT;
    return paused;
  };
  let terminalFailure: ClosingReviewGate['terminalFailure'] = null;

  const workKey = async (disposition: Disposition) =>
    closingWorkKey(await readClosingWorkIndex(subject, conditionsVersion, sources), disposition);

  /** The verdict takes effect: it is remembered for this work state and shapes what the turn still owes. */
  const apply = (
    declaration: TurnCompletionDeclaration,
    key: string,
    verdict: ClosingReviewVerdict,
    reused: boolean,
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
    accepted = verdict.verdict === 'accept' ? { key, disposition: declaration.disposition } : null;
    if (verdict.verdict === 'reject' && !reused && refuse(true)) {
      pending = null;
      return {
        accepted: false,
        details: verdictDetails(verdict, reused),
        text: pausedText(declaration.disposition, verdict),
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

  /** One review of materials for this work state; cancellation propagates, a spent or final cycle is reported. */
  const review = async (declaration: TurnCompletionDeclaration, index: ClosingWorkIndex, signal: AbortSignal) => {
    agreement ??= readClosingAgreement(subject, sources);
    const budgetTokens =
      verdictInputBudget(input.route.requestPlan, CLOSING_REVIEW_INPUT_CAP_TOKENS, CLOSING_REVIEW_MAX_TOKENS) -
      charsToTokens(CLOSING_REVIEW_RULES.length + agreement.content.length);
    const materials = buildClosingReviewMaterials({
      subject,
      agreement,
      index,
      declaration,
      previousVerdicts: previous.map(({ key: _key, ...rest }) => rest),
      budgetTokens,
    });
    return input.runReview({ agreement, materials, signal });
  };

  return {
    reviews: (disposition) => REVIEWED.has(disposition),
    get terminalFailure() {
      return terminalFailure;
    },
    get pausedForUser() {
      return paused;
    },
    noteRefusedDeclaration: () => refuse(false),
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
        return (await workKey(accepted.disposition)) === accepted.key;
      } catch {
        return false;
      }
    },
    decide: async (declaration, toolCallId, signal) => {
      accepted = null;
      // The turn may stop, be superseded or hand off during any await; a verdict for it then no longer applies.
      const stillCurrent = () => !signal.aborted && input.isCurrent();
      let index: ClosingWorkIndex;
      let key: string;
      try {
        index = await readClosingWorkIndex(subject, conditionsVersion, sources);
        key = closingWorkKey(index, declaration.disposition);
      } catch (error) {
        return unavailable(declaration, materialsFailure(error), 0, toolCallId, true);
      }
      if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.');
      const cached = cache.get(key);
      if (cached) return apply(declaration, key, cached, true);
      let verdict: ClosingReviewVerdict;
      try {
        verdict = await review(declaration, index, signal);
      } catch (error) {
        if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.', { cause: error });
        if (!(error instanceof ClosingReviewCycleError))
          return unavailable(declaration, materialsFailure(error), 0, toolCallId, true);
        const final = !error.exhausted || failedCycles >= 1;
        if (error.exhausted) failedCycles += 1;
        return unavailable(declaration, error.failure, error.attempts, toolCallId, final);
      }
      if (!stillCurrent()) throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.');
      input.assertExecutionCurrent();
      return apply(declaration, key, verdict, false);
    },
  };
}
