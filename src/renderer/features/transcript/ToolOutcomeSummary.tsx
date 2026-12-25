import React from 'react';
import { AppError } from '@shared/errors/appError';
import { useI18n } from '../../i18n';
import { humanizeError } from '../../i18n/humanizeError';
import { OverflowFade } from '../../ui/OverflowFade';
import { WorkDisclosure } from './WorkDisclosure';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { leadingGap } from './workProcessOutcome';
import { toolDisplayName } from './workProcessToolCatalog';
import type { ToolOutcome } from './workProcessOutcome';

type CompletionOutcome = Extract<ToolOutcome, { type: 'completion' }>;

/** Every gap as one group: what remains, why it stops, what was tried and when it can go on. */
const GapList: React.FC<{ items: NonNullable<CompletionOutcome['unresolved']> }> = ({ items }) => {
  const { t } = useI18n();
  return (
    <ul className="work-process-outcome-items" aria-label={t('chat.toolOutcomeUnresolved')}>
      {items.map((item, index) => (
        <li key={index}>
          <span className="work-process-outcome-item-head">
            <span className="work-process-outcome-item-gap">{item.gap}</span>
            <span className="work-process-outcome-meta">{t(`chat.toolOutcomeBlocker.${item.blocker}`)}</span>
          </span>
          {item.attempted ? (
            <span className="work-process-outcome-item-detail">
              {t('chat.toolOutcomeAttempted', { attempted: item.attempted })}
            </span>
          ) : null}
          {item.resumeWhen ? (
            <span className="work-process-outcome-item-detail">
              {t('chat.toolOutcomeResumeWhen', { resumeWhen: item.resumeWhen })}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
};

/**
 * A completion declaration reads in three lines: what was delivered, the one sentence that carries the result, and
 * the gap that matters most. The review's reasoning and every gap in full sit behind their own disclosures, which
 * appear only when they hold something the three lines do not already say.
 */
const CompletionOutcomeSummary: React.FC<{ outcome: CompletionOutcome; scopeKey: string }> = ({
  outcome,
  scopeKey,
}) => {
  const { t } = useI18n();
  const [reviewOpen, toggleReview] = useScopedWorkDisclosure(`outcome-review-${scopeKey}`, false);
  const [gapsOpen, toggleGaps] = useScopedWorkDisclosure(`outcome-gaps-${scopeKey}`, false);
  const { review, summary } = outcome;
  const accepted = !review || review.verdict === 'accept';
  const items = outcome.unresolved ?? [];
  const lead = leadingGap(items);
  const conclusion = (accepted ? summary : undefined) ?? review?.basis;
  const reviewLines = [
    accepted && summary ? review?.basis : '',
    review?.nextAction ? t('chat.toolOutcomeClosingReviewNext', { action: review.nextAction }) : '',
    review?.reused ? t('chat.toolOutcomeClosingReviewReused') : '',
  ].filter(Boolean);
  const gapsHidden =
    items.length > 1 || (items.length === 1 && (!lead || Boolean(lead.item.attempted || lead.item.resumeWhen)));
  if (!conclusion && !review?.errorCode && !lead && !reviewLines.length && !gapsHidden) return null;
  return (
    <div className="work-process-tool-card-body work-process-outcome is-completion">
      {conclusion ? <p className="work-process-outcome-conclusion">{conclusion}</p> : null}
      {review?.errorCode ? (
        <p className="work-process-outcome-note">
          {humanizeError(new AppError(review.errorCode), t, 'chat.toolOutcomeClosingReviewIncomplete')}
        </p>
      ) : null}
      {lead ? (
        <p className="work-process-outcome-lead">
          <span className="work-process-outcome-item-gap">{lead.item.gap}</span>
          <span className="work-process-outcome-meta">
            {t(`chat.toolOutcomeBlocker.${lead.item.blocker}`)}
            {lead.others ? ` · ${t('chat.toolOutcomeMoreGaps', { count: lead.others })}` : ''}
          </span>
        </p>
      ) : null}
      {reviewLines.length ? (
        <WorkDisclosure
          variant="inline"
          title={t('chat.toolOutcomeReviewBasis')}
          open={reviewOpen}
          onToggle={toggleReview}
        >
          <div className="work-process-outcome-review">
            {reviewLines.map((line, index) => (
              <p key={index}>{line}</p>
            ))}
          </div>
        </WorkDisclosure>
      ) : null}
      {gapsHidden ? (
        <WorkDisclosure
          variant="inline"
          title={
            items.length === 1
              ? t(gapsOpen ? 'chat.workProcessHideDiagnostic' : 'chat.workProcessShowDiagnostic')
              : t('chat.toolOutcomeAllGaps', { count: items.length })
          }
          open={gapsOpen}
          onToggle={toggleGaps}
        >
          <GapList items={items} />
        </WorkDisclosure>
      ) : null}
    </div>
  );
};

export const ToolOutcomeSummary: React.FC<{ outcome: ToolOutcome; scopeKey: string }> = ({ outcome, scopeKey }) => {
  const { t } = useI18n();
  if (outcome.type === 'completionCheck') return null;
  if (outcome.type === 'completion') return <CompletionOutcomeSummary outcome={outcome} scopeKey={scopeKey} />;
  let title: string;
  let meta: string;
  if (outcome.type === 'investigation') {
    const kind = outcome.kind ? t(`control.rightRail.artifacts.kind.${outcome.kind}`) : '';
    title = outcome.title || kind || t('chat.toolOutcomeArtifact');
    meta = [outcome.title ? kind : '', outcome.status ? t(`control.rightRail.artifacts.status.${outcome.status}`) : '']
      .filter(Boolean)
      .join(' · ');
  } else {
    title =
      outcome.names.map((name) => toolDisplayName(name, t)).join(t('chat.listSeparator')) ||
      t('chat.toolOutcomeNoTools');
    meta = t(outcome.count === 1 ? 'chat.toolOutcomeToolOne' : 'chat.toolOutcomeToolsCount', { count: outcome.count });
  }
  return (
    <div className="work-process-tool-card-body work-process-outcome">
      <span className="work-process-outcome-title">
        <OverflowFade text={title} />
      </span>
      {meta ? <span className="work-process-outcome-meta">{meta}</span> : null}
    </div>
  );
};
