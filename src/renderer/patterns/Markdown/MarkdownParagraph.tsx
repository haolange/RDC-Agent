import React, { useContext } from 'react';
import { InvestigationResultCard } from '../investigation/InvestigationResultCard';
import { loneRecordLink, MarkdownCardScope } from './markdownRecordLink';
import { useMarkdownSourceScope } from './markdownSources';

type ParagraphProps = React.HTMLAttributes<HTMLParagraphElement> & { node?: unknown };

/**
 * A Markdown paragraph. One that is nothing but a link to a versioned investigation record becomes that record's
 * card in a finished, interactive answer; the card itself decides whether the record reads as one and otherwise
 * renders the paragraph with its chip.
 */
export function MarkdownParagraph({ node, children, ...rest }: ParagraphProps) {
  const cards = useContext(MarkdownCardScope);
  const { sessionId } = useMarkdownSourceScope();
  const paragraph = <p {...rest}>{children}</p>;
  const link = cards && sessionId ? loneRecordLink(node) : null;
  if (!link || !sessionId) return paragraph;
  return <InvestigationResultCard key={link.href} link={link} sessionId={sessionId} fallback={paragraph} />;
}
