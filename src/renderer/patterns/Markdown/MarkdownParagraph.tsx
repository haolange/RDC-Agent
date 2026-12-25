import React, { useContext } from 'react';
import { useI18n } from '../../i18n';
import { ChatSurface } from '../investigation/ChatSurface';
import { InvestigationResultCard } from '../investigation/InvestigationResultCard';
import { loneRecordLink, loneSurfaceLink, MarkdownCardScope, MarkdownSurfaceScope } from './markdownRecordLink';
import { useMarkdownSourceScope } from './markdownSources';

type ParagraphProps = React.HTMLAttributes<HTMLParagraphElement> & {
  node?: { position?: { end: { offset?: number } } };
};

/**
 * A Markdown paragraph. One that is nothing but a chat surface link becomes that surface once its block is complete.
 * One that is nothing but a link to a versioned investigation record becomes that record's card in a finished,
 * interactive answer; the card itself decides whether the record reads as one and otherwise renders the paragraph
 * with its chip.
 */
export function MarkdownParagraph({ node, children, ...rest }: ParagraphProps) {
  const { t } = useI18n();
  const cards = useContext(MarkdownCardScope);
  const surfaceCompleteThrough = useContext(MarkdownSurfaceScope);
  const { sessionId } = useMarkdownSourceScope();
  const endOffset = node?.position?.end.offset ?? Number.POSITIVE_INFINITY;
  const surface = endOffset <= surfaceCompleteThrough && sessionId ? loneSurfaceLink(node) : null;
  if (surface && sessionId) return <ChatSurface key={surface.href} sessionId={sessionId} link={surface.href} />;
  // A truncated surface destination is plain text to Markdown. Never guess the missing content hash.
  if (
    cards &&
    sessionId &&
    typeof children === 'string' &&
    /^\[[^\]\n]*\]\(session:\/\/surfaces\/\S+$/i.test(children.trim())
  ) {
    return <p {...rest}>{t('presentation.surfaceUnreadable')}</p>;
  }
  const paragraph = <p {...rest}>{children}</p>;
  const link = cards && sessionId ? loneRecordLink(node) : null;
  if (!cards || !link || !sessionId) return paragraph;
  return (
    <InvestigationResultCard
      key={link.href}
      link={link}
      sessionId={sessionId}
      fallback={paragraph}
      comparisons={cards}
    />
  );
}
