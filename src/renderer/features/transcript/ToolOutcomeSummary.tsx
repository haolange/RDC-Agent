import React from 'react';
import { AppError } from '@shared/errors/appError';
import { useI18n } from '../../i18n';
import { humanizeError } from '../../i18n/humanizeError';
import { OverflowFade } from '../../ui/OverflowFade';
import { toolDisplayName } from './workProcessToolCatalog';
import type { ToolOutcome, ToolOutcomeReview } from './workProcessOutcome';

/** What the closing review decided about the declaration, in the same quiet type as the rest of the outcome. */
const ClosingReviewLines: React.FC<{ review: ToolOutcomeReview }> = ({ review }) => {
  const { t } = useI18n();
  const lines = [
    review.basis,
    review.nextAction ? t('chat.toolOutcomeClosingReviewNext', { action: review.nextAction }) : '',
    review.errorCode ? humanizeError(new AppError(review.errorCode), t, 'chat.toolOutcomeClosingReviewIncomplete') : '',
    review.reused ? t('chat.toolOutcomeClosingReviewReused') : '',
  ].filter(Boolean);
  return lines.length ? (
    <div className="work-process-outcome-review">
      {lines.map((line, index) => (
        <p key={index}>{line}</p>
      ))}
    </div>
  ) : null;
};

export const ToolOutcomeSummary: React.FC<{ outcome: ToolOutcome }> = ({ outcome }) => {
  const { t } = useI18n();
  let title: string;
  let meta = '';
  if (outcome.type === 'investigation') {
    const kind = outcome.kind ? t(`control.rightRail.artifacts.kind.${outcome.kind}`) : '';
    title = outcome.title || kind || t('chat.toolOutcomeArtifact');
    meta = [outcome.title ? kind : '', outcome.status ? t(`control.rightRail.artifacts.status.${outcome.status}`) : '']
      .filter(Boolean)
      .join(' · ');
  } else if (outcome.type === 'completion') {
    title = t(`chat.toolOutcomeCompletion.${outcome.disposition}`);
  } else {
    title =
      outcome.names.map((name) => toolDisplayName(name, t)).join(t('chat.listSeparator')) ||
      t('chat.toolOutcomeNoTools');
    meta = t(outcome.count === 1 ? 'chat.toolOutcomeToolOne' : 'chat.toolOutcomeToolsCount', { count: outcome.count });
  }
  const items = outcome.type === 'completion' ? (outcome.unresolved ?? []) : [];
  const review = outcome.type === 'completion' ? outcome.review : undefined;
  return (
    <div className="work-process-tool-card-body work-process-outcome">
      <span className="work-process-outcome-title">
        <OverflowFade text={title} />
      </span>
      {meta ? <span className="work-process-outcome-meta">{meta}</span> : null}
      {review ? <ClosingReviewLines review={review} /> : null}
      {items.length ? (
        <ul className="work-process-outcome-items" aria-label={t('chat.toolOutcomeUnresolved')}>
          {items.map((item, index) => (
            <li key={index}>
              <span className="work-process-outcome-item-gap">{item.gap}</span>
              <span className="work-process-outcome-meta">{t(`chat.toolOutcomeBlocker.${item.blocker}`)}</span>
              <span className="work-process-outcome-item-detail">
                {t('chat.toolOutcomeItemDetail', { attempted: item.attempted, resumeWhen: item.resumeWhen })}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};
