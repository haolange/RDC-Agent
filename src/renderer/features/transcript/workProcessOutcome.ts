import { INVESTIGATION_ARTIFACT_KINDS, INVESTIGATION_ARTIFACT_STATUSES } from '@shared/types/renderdocInvestigation';
import { UNRESOLVED_BLOCKERS, type UnresolvedItem } from '@shared/types/unresolvedWork';
import { CLOSING_REVIEW_VERDICTS, type ClosingReviewVerdict } from '@shared/types/closingReview';
import { isErrorCode, type ErrorCode } from '@shared/errors/errorCodes';
import { parsePreview, toRecord } from './workProcessContentText';
import { getDetailsRecord } from './workProcessWebPresentation';
import type { InvestigationArtifactKind, InvestigationArtifactStatus } from '@shared/types/renderdocInvestigation';
import type { Translator } from '../../i18n/messages';

/** The closing review of a declaration as the Work Process shows it: plain sentences, never references. */
export interface ToolOutcomeReview {
  verdict: ClosingReviewVerdict;
  basis?: string;
  nextAction?: string;
  reused: boolean;
  errorCode?: ErrorCode;
}

export type ToolOutcome =
  | { type: 'investigation'; title: string; kind?: InvestigationArtifactKind; status?: InvestigationArtifactStatus }
  | { type: 'completionCheck'; ready: boolean }
  | {
      type: 'completion';
      disposition: 'completed' | 'partial' | 'blocked' | 'cancelled' | 'budget_paused';
      /** The model's own account of the result, when the declaration carried one. */
      summary?: string;
      unresolved?: UnresolvedItem[];
      review?: ToolOutcomeReview;
    }
  | { type: 'toolSearch'; count: number; names: string[] };

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function closingReviewOf(details: Record<string, unknown> | null | undefined): ToolOutcomeReview | undefined {
  const review = toRecord(details?.closingReview);
  const verdict = CLOSING_REVIEW_VERDICTS.find((value) => value === review?.verdict);
  if (!review || !verdict) return undefined;
  const errorCode =
    typeof review.errorCode === 'string' && isErrorCode(review.errorCode) ? review.errorCode : undefined;
  return {
    verdict,
    ...(text(review.basis) ? { basis: text(review.basis) } : {}),
    ...(text(toRecord(review.action)?.instruction) ? { nextAction: text(toRecord(review.action)?.instruction) } : {}),
    reused: review.reused === true,
    ...(errorCode ? { errorCode } : {}),
  };
}

/**
 * The gap a closing review card leads with: the first one something actually blocks (work outside what the goal
 * needs is never the headline), with how many other gaps the card holds besides it.
 */
export function leadingGap(items: readonly UnresolvedItem[]): { item: UnresolvedItem; others: number } | undefined {
  const item = items.find((entry) => entry.blocker !== 'not_required');
  return item ? { item, others: items.length - 1 } : undefined;
}

/** Readiness, an accepted delivery, and a review that did not accept a declaration have distinct titles. */
export function toolOutcomeVerb(outcome: ToolOutcome | undefined, t: Translator): string | undefined {
  if (outcome?.type === 'completionCheck') {
    return t(outcome.ready ? 'chat.toolOutcomeReadinessReady' : 'chat.toolOutcomeReadinessGaps');
  }
  if (outcome?.type !== 'completion') return undefined;
  const verdict = outcome.review?.verdict;
  return verdict && verdict !== 'accept'
    ? t(`chat.toolOutcomeClosingReview.${verdict}`)
    : t(`chat.toolOutcomeCompletion.${outcome.disposition}`);
}

/** Present structured results. Protocol receipts are available via diagnostics. */
export function getToolOutcome(toolName: string, parsed: unknown, argsPreview?: string): ToolOutcome | undefined {
  const record = toRecord(parsed);
  const details = getDetailsRecord(record) ?? record;
  const args = toRecord(parsePreview(argsPreview));
  if (toolName === 'investigation_read' || toolName === 'investigation_write' || toolName === 'investigation_schema') {
    const manifest = toRecord(details?.manifest);
    const kind = manifest?.kind ?? details?.kind ?? args?.kind;
    const status = manifest?.status;
    return {
      type: 'investigation',
      title: text(manifest?.title) || (toolName === 'investigation_write' ? text(args?.title) : ''),
      kind: INVESTIGATION_ARTIFACT_KINDS.find((value) => value === kind),
      status: INVESTIGATION_ARTIFACT_STATUSES.find((value) => value === status),
    };
  }
  if (toolName === 'turn_complete') {
    if (details?.dryRun === true) {
      return typeof details.ready === 'boolean' ? { type: 'completionCheck', ready: details.ready } : undefined;
    }
    const disposition = details?.disposition;
    if (
      disposition === 'completed' ||
      disposition === 'partial' ||
      disposition === 'blocked' ||
      disposition === 'cancelled' ||
      disposition === 'budget_paused'
    ) {
      // Structured items come from the recorded declaration; a declaration with nothing left carries none.
      const unresolved = Array.isArray(details?.unresolved)
        ? details.unresolved.flatMap((item) => {
            const entry = toRecord(item);
            const blocker = UNRESOLVED_BLOCKERS.find((value) => value === entry?.blocker);
            return entry && blocker && text(entry.gap)
              ? [
                  {
                    gap: text(entry.gap),
                    attempted: text(entry.attempted),
                    blocker,
                    resumeWhen: text(entry.resumeWhen),
                  },
                ]
              : [];
          })
        : [];
      const review = closingReviewOf(details);
      const summary = text(details?.summary);
      return {
        type: 'completion',
        disposition,
        ...(summary ? { summary } : {}),
        ...(unresolved.length ? { unresolved } : {}),
        ...(review ? { review } : {}),
      };
    }
  }
  if (toolName === 'tool_search' && Array.isArray(details?.matches)) {
    const names = details.matches.map((item) => text(toRecord(item)?.name)).filter(Boolean);
    const count =
      typeof details.total === 'number' && Number.isFinite(details.total) ? details.total : details.matches.length;
    return { type: 'toolSearch', count, names };
  }
  return undefined;
}
