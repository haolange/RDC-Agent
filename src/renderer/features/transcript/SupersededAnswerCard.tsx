import React, { useId, useState } from 'react';
import { Reveal } from '../../ui/Reveal';
import { cn } from '../../lib/cn';
import { useI18n } from '../../i18n';
import { MessageMarkdown } from '../../patterns/Markdown/MessageMarkdown';
import { Button } from '../../ui/Button';
import { Chevron } from '../../ui/Chevron';
import { Icon } from '../../ui/Icon';
import { PlainButton } from '../../ui/PlainButton';
import { usePlanPreviewOverflow } from './usePlanPreviewOverflow';
import './plan-card.css';

/**
 * A reply the runtime sent back before it was published: Working keeps it for reference, folded in the plan card shell
 * under a fade, so the full report never appears twice. Opened, the whole draft reads in place.
 */
export const SupersededAnswerCard: React.FC<{ text: string }> = ({ text }) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const toggle = React.useRef<HTMLButtonElement>(null);
  // Measured again whenever the excerpt remounts, after the card folds.
  const { previewRef, overflowing } = usePlanPreviewOverflow(expanded ? '' : text);
  const title = t('chat.supersededAnswerTitle');
  return (
    <section
      className={cn('plan-card', 'plan-reply-card', 'superseded-answer-card', expanded && 'is-expanded')}
      data-testid="superseded-answer-card"
      onClick={(event) => {
        // Folded, the whole card opens it; opened, only the header folds it so reading and selecting stay free.
        if (expanded || window.getSelection()?.toString()) return;
        if ((event.target as Element).closest('button, a, input, summary')) return;
        setExpanded(true);
      }}
    >
      <PlainButton
        ref={toggle}
        className="plan-reply-card__toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        aria-label={title}
        onClick={() => setExpanded((open) => !open)}
      >
        <span className="plan-card__head">
          <span className="plan-card__kind">
            <Icon name="file-text" size={14} className="plan-card__icon" />
            {title}
          </span>
          <span className="plan-reply-card__state">
            <Chevron open={expanded} size={12} />
          </span>
        </span>
      </PlainButton>
      <div id={bodyId}>
        <Reveal
          open={expanded}
          preview={
            <div ref={previewRef} className={cn('plan-card__preview', overflowing && 'is-overflowing')}>
              <MessageMarkdown content={text} deferHeavyPlugins interactive={false} />
            </div>
          }
        >
          <div className="plan-reply-card__body">
            <MessageMarkdown content={text} />
            <Button
              variant="ghost"
              size="sm"
              className="plan-reply-card__fold"
              onClick={() => {
                toggle.current?.focus();
                setExpanded(false);
              }}
            >
              {t('chat.supersededAnswerCollapse')}
            </Button>
          </div>
        </Reveal>
      </div>
    </section>
  );
};
