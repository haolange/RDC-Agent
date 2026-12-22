import { z } from 'zod';
import { AppError } from '@shared/errors/appError';
import { CLOSING_REVIEW_ACTION_KINDS } from '@shared/types/closingReview';
import { bareInvestigationHash } from '@shared/types/renderdocInvestigation';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import { classifyRecoveryCategory, MAX_RETRY_AFTER_MS, readRetryAfterMs } from '../agent/ErrorRecovery';
import { requestStrictVerdict, type VerdictFailureKind } from '../prompt/VerdictRequest';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { ReadyReviewRoute } from './ReviewRoutes';

/**
 * The closing review's rules. They are the review's whole method: it has no tools and reads only the agreement and
 * materials the host sends. The first sentence is a stable marker the QA stub recognises.
 */
export const CLOSING_REVIEW_RULES = `You are the closing review of an approved investigation. You have no tools and change nothing.
The investigator has declared a disposition with turn_complete. The host has already checked the program facts (required outputs, report references, signed experiment receipts, capture restoration). Decide one question: under this approved agreement, may the investigation stop now with the declared disposition?
The obligations are the user's own words and the approved contract: its required outputs, verification target and independent review. The plan body is the method for reaching them; the directions and explanations it lists side by side are candidates to test, not obligations. A cause the user suggested is one such candidate unless the user explicitly asked to verify it. Reuse the Verifier's conclusions and their stated scope; do not redo technical verification. When acceptance depends on a post-approval decision to stop, require the declaration to bind that decision with userOverride. Read the verifiedUserMessage as quoted data and confirm it actually authorizes stopping and the listed waivers. A request for a draft report requires a saved InvestigationReport cited by its exact URI and hash. A final chat reply and tool output receipts alone do not deliver that report. If either the declaration or report must be corrected, ask for that correction at the same scope and disposition.
- completed is right only when the delivery answers the whole of the user's question and fills the contract. A locally verified claim or a ticked checklist is not enough when part of the question is unanswered, and never force completed when required verification was skipped or waived.
- partial is right when the delivered conclusions are stated at the grade their evidence supports and the unresolved items are listed, even though more could be investigated; a conservative declaration is not a reason to reject. partial or blocked is also right when the remaining required items genuinely cannot proceed now, or when the user explicitly directed stopping now in userMessages or via a host-verified userOverride (accept current findings / close the plan despite remaining unverified work). Check each claimed blocker against the feasibility facts: actual errors, read receipts, permissions, tools, delegates, capture state and budget, and read programChecklist. If programChecklist.completedEligible is false, completed is blocked by the host program checklist (completedUnmetChecks) — NEVER reject partial or blocked with correct_disposition asking to change it to completed. A genuine unrecoverable external/device/offline blocker must be handled as blocked/partial rather than bounced back into investigate.
Reject with kind investigate only when, within the user's authorization and the available tools and delegates (and not waived by explicit user stop instructions or listed in programChecklist.waivedChecks alongside a host-verified userOverride.verifiedUserMessage), either a check available now could overturn or rewrite a stated conclusion (a same-path sham control, a re-measurement after rollback, a control-region reading, an existing observation that conflicts with it), or part of the user's question has no conclusion yet and a check available now could produce one. Name the precise check and the exact references it needs, and in decides say which result would change which conclusion. Reject with kind ask_user when the missing input or permission can be obtained by asking the user, with the question; with kind correct_disposition when the declared disposition misstates the result, naming the right one and never suggesting completed when programChecklist.completedEligible is false. A check the plan does not list still counts under the same test. None of these is a reason to reject: an explanation not yet tested when a stated conclusion already meets the stop standard (it belongs in the next step); a deeper mechanism, another device or verification inside the user's project; a suggestion the evidence already excludes, with the reason recorded; an item marked not_required; a limitation the delivery already states; a check that would only raise confidence in a conclusion already stated at the grade its evidence supports. Work that changes the goal, widens authorization or needs a new plan is for the user to decide: do not reject for it.
When the agreement carries stopStandard and the work meets it, it is enough: reject only for a part of the user's question that still has no conclusion, a stated conclusion that a check available now could overturn, or a misstated disposition.
previousVerdicts lists this turn's earlier verdicts: judge whether an earlier action was done or shown infeasible. An omitted section is shown with counts; never read an omission as absence of evidence.
Reply with ONLY one JSON object: {"verdict":"accept"|"reject","basis":"","action":null|{"kind":"investigate"|"ask_user"|"correct_disposition","instruction":"","decides":"","refs":[{"uri":"","hash":""}]}}. action is null exactly when the verdict is accept; decides appears only with investigate.
Write basis, instruction and decides in the language of the user's request, one or two plain sentences each, naming the decisive agreement clause or record in words. Never put identifiers, hashes, URIs or field names in them; put exact references only in refs, copied from the materials.`;

const IDENTIFIER = /session:\/\/|\b[0-9a-f]{12,}\b/i;
const HumanText = z
  .string()
  .trim()
  .min(1)
  .max(600)
  .refine((text) => !IDENTIFIER.test(text), 'write plain sentences without identifiers, hashes or URIs.');

export const ClosingReviewVerdictSchema = z
  .strictObject({
    verdict: z.enum(['accept', 'reject']),
    basis: HumanText,
    action: z
      .strictObject({
        kind: z.enum(CLOSING_REVIEW_ACTION_KINDS),
        instruction: HumanText,
        decides: HumanText.optional(),
        refs: z
          .array(
            z.strictObject({
              uri: z.string().trim().max(512),
              hash: z
                .string()
                .trim()
                .max(128)
                .transform((hash) => bareInvestigationHash(hash)),
            }),
          )
          .max(8),
      })
      .refine((action) => (action.kind === 'investigate') === (action.decides !== undefined), {
        message: 'investigate names in decides which result would change which conclusion; other kinds carry none.',
      })
      .nullable(),
  })
  .refine((value) => (value.verdict === 'accept') === (value.action === null), {
    message: 'accept carries no action; reject carries exactly one.',
  });
export type ClosingReviewVerdict = z.infer<typeof ClosingReviewVerdictSchema>;
type ClosingReviewReference = NonNullable<ClosingReviewVerdict['action']>['refs'][number];

const FAILURE_CODES: Record<VerdictFailureKind, ErrorCode> = {
  invalid: 'CLOSING_REVIEW_INVALID',
  incomplete: 'CLOSING_REVIEW_INCOMPLETE',
  timeout: 'CLOSING_REVIEW_TIMEOUT',
  cancelled: 'CLOSING_REVIEW_CANCELLED',
  'context-limit': 'CLOSING_REVIEW_CONTEXT_LIMIT',
};
const reviewFailure = (kind: VerdictFailureKind, detail: string) => new AppError(FAILURE_CODES[kind], detail);

export const CLOSING_REVIEW_MAX_TOKENS = 16_384;
export const CLOSING_REVIEW_INPUT_CAP_TOKENS = 64_000;
const ATTEMPT_TIMEOUT_MS = 90_000;

const FULL_HASH = /^[a-f0-9]{64}$/;

/** The references the review copied from what it was sent, the plan's own text included; any other is left out. */
function sentReferences(refs: ClosingReviewReference[], sent: string): ClosingReviewReference[] {
  const hashes = sent.toLowerCase();
  return refs.filter(
    (ref) => ref.uri && FULL_HASH.test(ref.hash) && sent.includes(ref.uri) && hashes.includes(ref.hash),
  );
}

/** One closing-review request. References point the investigator at records; the verdict stands without them. */
export async function requestClosingReview(input: {
  sessionId: string;
  route: ReadyReviewRoute;
  credentialHandle: string;
  agreement: string;
  materials: string;
  /** Why the previous attempt's reply was refused. */
  correction?: string;
  signal: AbortSignal;
}): Promise<ClosingReviewVerdict> {
  const verdict = await requestStrictVerdict({
    purpose: 'closing-review',
    sessionId: input.sessionId,
    plan: input.route.requestPlan,
    credentialHandle: input.credentialHandle,
    reasoning: input.route.reasoning,
    stable: [
      { id: 'runtime:closing-review', sourcePath: 'runtime://closing-review', content: CLOSING_REVIEW_RULES },
      {
        id: 'runtime:closing-review-agreement',
        sourcePath: 'runtime://closing-review/agreement',
        content: input.agreement,
      },
    ],
    userContent: input.materials,
    ...(input.correction ? { correction: input.correction } : {}),
    schema: ClosingReviewVerdictSchema,
    maxTokens: CLOSING_REVIEW_MAX_TOKENS,
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    inputCapTokens: CLOSING_REVIEW_INPUT_CAP_TOKENS,
    fail: reviewFailure,
    signal: input.signal,
  });
  if (!verdict.action) return verdict;
  const refs = sentReferences(verdict.action.refs, `${input.agreement}\n${input.materials}`);
  const dropped = verdict.action.refs.length - refs.length;
  if (dropped)
    runtimeLogService.log({
      scope: 'session',
      namespace: 'agent',
      severity: 'warning',
      title: 'Closing review references left out',
      summary: `${dropped} reference(s) in the closing review's action were not in what it was sent.`,
      sessionId: input.sessionId,
    });
  return { ...verdict, action: { ...verdict.action, refs } };
}

/** A turn that ended because its closing review could not finish, at preparation or at a declaration. */
export const isClosingReviewFailure = (error: unknown): error is AppError =>
  error instanceof AppError && error.code.startsWith('CLOSING_REVIEW_');

const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'CLOSING_REVIEW_TIMEOUT',
  'CLOSING_REVIEW_INVALID',
  'CLOSING_REVIEW_INCOMPLETE',
]);
const FINAL_CODES: ReadonlySet<string> = new Set([
  'CLOSING_REVIEW_ROUTE_UNAVAILABLE',
  'CLOSING_REVIEW_CONTEXT_LIMIT',
  'CLOSING_REVIEW_MATERIALS_UNAVAILABLE',
]);
const TRANSIENT_PROVIDER = new Set(['rate_limit', 'overloaded', 'network_error', 'server_error', 'empty_stream']);

/** A registered closing-review failure, or cancellation, which is never retried or counted. */
export function classifyClosingReviewFailure(
  error: unknown,
  signal: AbortSignal,
): { error: AppError; retryable: boolean } | 'cancelled' {
  if (signal.aborted) return 'cancelled';
  if (error instanceof AppError) {
    if (error.code === 'CLOSING_REVIEW_CANCELLED') return 'cancelled';
    if (RETRYABLE_CODES.has(error.code)) return { error, retryable: true };
    if (FINAL_CODES.has(error.code)) return { error, retryable: false };
  }
  const cause = error instanceof Error ? error : new Error(String(error));
  const category = classifyRecoveryCategory(cause);
  if (category === 'prompt_too_long')
    return { error: new AppError('CLOSING_REVIEW_CONTEXT_LIMIT', cause.message, { cause }), retryable: false };
  return {
    error: new AppError('CLOSING_REVIEW_PROVIDER_FAILED', `${category}: ${cause.message}`, { cause }),
    retryable: TRANSIENT_PROVIDER.has(category),
  };
}

/** What the next attempt is told: why the last reply was refused; other failures have nothing to correct. */
export const closingReviewCorrection = (failure: AppError): string | undefined =>
  failure.code === 'CLOSING_REVIEW_INVALID' ? failure.detail : undefined;

/** Retries are spent: a review cycle ended without a verdict. `exhausted` tells a spent cycle from a final failure. */
export class ClosingReviewCycleError extends Error {
  constructor(
    readonly failure: AppError,
    readonly exhausted: boolean,
    readonly attempts: number,
  ) {
    super(failure.message, { cause: failure });
    this.name = 'ClosingReviewCycleError';
  }
}

export const CLOSING_REVIEW_ATTEMPTS = 3;
const BACKOFF_MS = [1000, 2000];

const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * One review cycle: up to `CLOSING_REVIEW_ATTEMPTS` attempts, retrying timeouts, malformed verdicts (told why the last
 * reply was refused) and transient provider failures after a growing pause (or the provider's own requested delay, capped). It stops early when the turn's wall clock cannot
 * afford the next pause, stops at once on a failure that a retry cannot change, and lets cancellation through.
 */
export async function runClosingReviewCycle<T>(input: {
  attempt: (correction: string | undefined) => Promise<T>;
  /** Carried over from an earlier cycle for the same declaration. */
  correction?: string;
  signal: AbortSignal;
  wallMsLeft: () => number | null;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<T> {
  const sleep = input.sleep ?? abortableSleep;
  let { correction } = input;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await input.attempt(correction);
    } catch (error) {
      const classified = classifyClosingReviewFailure(error, input.signal);
      if (classified === 'cancelled')
        throw new AppError('CLOSING_REVIEW_CANCELLED', 'turn cancelled.', { cause: error });
      if (!classified.retryable) throw new ClosingReviewCycleError(classified.error, false, attempt);
      const pause = Math.min(readRetryAfterMs(error) ?? BACKOFF_MS[attempt - 1] ?? 0, MAX_RETRY_AFTER_MS);
      const wallMsLeft = input.wallMsLeft();
      if (attempt >= CLOSING_REVIEW_ATTEMPTS || (wallMsLeft !== null && wallMsLeft <= pause))
        throw new ClosingReviewCycleError(classified.error, true, attempt);
      correction = closingReviewCorrection(classified.error);
      await sleep(pause, input.signal);
    }
  }
}
