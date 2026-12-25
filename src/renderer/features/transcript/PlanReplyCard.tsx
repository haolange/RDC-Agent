import React, { useId, useRef } from 'react';
import { Reveal } from '../../ui/Reveal';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';
import { cn } from '../../lib/cn';
import { useI18n } from '../../i18n';
import { MessageMarkdown } from '../../patterns/Markdown/MessageMarkdown';
import { FailureAlert } from '../../patterns/FailureAlert';
import { Button } from '../../ui/Button';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
import { PlainButton } from '../../ui/PlainButton';
import { planPreview } from './planPreview';
import { usePlanPreviewOverflow } from './usePlanPreviewOverflow';
import { usePlanDocumentCommands } from './PlanDocumentActions';
import { PlanDocumentBody, usePlanDocument } from './PlanDocument';
import type { ConversationPlanReview } from '@shared/types/planReview';
import './plan-card.css';

/**
 * The approved plan a reply delivers. Folded, it shows the opening under a fade in the shared card shell. Opened, the
 * verified plan and its document actions unfold in the transcript. Working's plan card opens the reader instead.
 */
export const PlanReplyCard: React.FC<{ plan: ConversationPlanReview; sessionId: string | null }> = ({
  plan,
  sessionId,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useWorkspaceValue<boolean>('plan:' + plan.hash, false);

  const toggleRef = useRef<HTMLButtonElement>(null);
  const bodyId = useId();
  const preview = planPreview(plan);
  // The full text is read only once the person opens the card, and again for a new revision.
  const document = usePlanDocument(plan, expanded ? sessionId : null);
  const request =
    sessionId === null
      ? null
      : {
          sessionId,
          planId: plan.planId,
          revision: plan.revision,
          uri: plan.uri,
          expectedHash: plan.hash,
        };
  const ready = expanded && !document.loading;
  const { previewRef, overflowing } = usePlanPreviewOverflow(ready ? '' : preview);
  const commands = usePlanDocumentCommands(request, document.markdown, document.loading);

  return (
    <section
      className={cn('plan-card', 'plan-reply-card', `is-${plan.status}`, expanded && 'is-expanded')}
      data-plan-id={plan.planId}
      data-testid="plan-reply-card"
      onClick={(event) => {
        // Folded, the whole card opens it; opened, only the header folds it so reading and selecting stay free.
        if (expanded || window.getSelection()?.toString()) return;
        if ((event.target as Element).closest('button, a, input, summary')) return;
        setExpanded(true);
      }}
    >
      {/* One head row: kind and state fold the card from the left; opened, the document actions take its right end. */}
      <div className="plan-reply-card__bar">
        <PlainButton
          ref={toggleRef}
          className="plan-reply-card__toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          data-tooltip={ready ? undefined : plan.title}
          aria-label={`${t('chat.planReplyKind')} · ${plan.title}`}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="plan-card__head">
            <span className="plan-card__kind">
              <Icon name="plan-artifact" size={14} className="plan-card__icon" />
              {t('chat.planReplyKind')}
            </span>
            <span className="plan-reply-card__state plan-card__state is-approved">
              {t('chat.planReviewStatusApproved')}
              <Chevron open={expanded} size={12} />
            </span>
          </span>
        </PlainButton>
        {ready ? <div className="plan-reply-card__actions">{commands.buttons}</div> : null}
      </div>
      {ready && (commands.notice || commands.failure) ? (
        <div className="plan-reply-card__action-status">
          {commands.notice ? (
            <p className="plan-document-actions__notice" role="status">
              {commands.notice}
            </p>
          ) : null}
          {commands.failure ? <FailureAlert reason={commands.failure} contextKey="app.error.actionFailed" /> : null}
        </div>
      ) : null}
      <div id={bodyId} aria-busy={document.loading}>
        <Reveal
          open={ready}
          preview={
            <div className="plan-reply-card__excerpt">
              <span className="plan-card__title">{plan.title}</span>
              <div ref={previewRef} className={cn('plan-card__preview', overflowing && 'is-overflowing')}>
                <MessageMarkdown content={preview} deferHeavyPlugins interactive={false} />
              </div>
            </div>
          }
        >
          <div className="plan-reply-card__body">
            {document.error ? <FailureAlert reason={document.error} contextKey="app.error.actionFailed" /> : null}
            <PlanDocumentBody document={document} />
            <Button
              variant="ghost"
              size="sm"
              className="plan-reply-card__fold"
              onClick={() => {
                toggleRef.current?.focus();
                setExpanded(false);
              }}
            >
              {t('chat.planReplyCollapse')}
              <Chevron direction="up" size={12} />
            </Button>
          </div>
        </Reveal>
      </div>
    </section>
  );
};
