import type { ErrorCode } from '../errors/errorCodes';

/** What a closing review decided about one `turn_complete` declaration, or that it could not decide. */
export const CLOSING_REVIEW_VERDICTS = ['accept', 'reject', 'unavailable'] as const;
export type ClosingReviewVerdict = (typeof CLOSING_REVIEW_VERDICTS)[number];

/** The one action a rejection hands back: a check to run, a question for the user, or a corrected disposition. */
export const CLOSING_REVIEW_ACTION_KINDS = ['investigate', 'ask_user', 'correct_disposition'] as const;
export type ClosingReviewActionKind = (typeof CLOSING_REVIEW_ACTION_KINDS)[number];

/**
 * The closing review as the `turn_complete` tool result details record it, so the Work Process can show it and a
 * reopened session still has it. `basis` and the action's instruction are plain sentences for people; the exact
 * references the action names travel only in the text the model reads.
 */
export interface ClosingReviewDetails {
  verdict: ClosingReviewVerdict;
  basis?: string;
  action?: { kind: ClosingReviewActionKind; instruction: string };
  /** The verdict was given earlier for the same declaration and unchanged work; no new review ran. */
  reused: boolean;
  errorCode?: ErrorCode;
}
