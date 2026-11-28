import React, { useState } from 'react';
import { normalizeWebUrl, webHostname } from '@shared/utils/webUrl';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { OverflowFade } from '../../ui/OverflowFade';
import { FaviconImage } from '../FaviconImage';
import { InvestigationPreview } from '../investigation/InvestigationPreview';
import { useMarkdownSourceScope, type MarkdownSource } from './markdownSources';

type AnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown };

const sourceTooltip = (source: MarkdownSource) =>
  [source.title, source.summary].filter(Boolean).join('\n') || source.url;

/** A page this turn read, cited inline: favicon and site, the title and summary on hover. */
export const CitationPill: React.FC<{ source: MarkdownSource }> = ({ source }) => (
  <a
    className="markdown-citation"
    href={source.url}
    target="_blank"
    rel="noreferrer noopener"
    data-tooltip={sourceTooltip(source)}
  >
    <FaviconImage domain={source.domain} />
    <OverflowFade className="markdown-citation-label" text={source.domain} />
  </a>
);

/**
 * Versioned records open the current session's reader. Footnotes stay on this page, visited sources become citations
 * and web links open outside the app under the main process's URL policy.
 */
export const MarkdownLink: React.FC<AnchorProps> = ({ href, children, node: _node, ...rest }) => {
  const { sources, sessionId } = useMarkdownSourceScope();
  const [opened, setOpened] = useState<{ href: string; sessionId: string } | null>(null);
  if (!href) return <span>{children}</span>;
  const record = parseInvestigationRecordLink(href);
  if (record) {
    if (!sessionId) return <span>{children}</span>;
    return (
      <>
        <a
          href={href}
          aria-haspopup="dialog"
          onClick={(event) => {
            event.preventDefault();
            setOpened({ href, sessionId });
          }}
        >
          {children}
        </a>
        {opened?.href === href && opened.sessionId === sessionId && (
          <InvestigationPreview sessionId={sessionId} row={record} onClose={() => setOpened(null)} />
        )}
      </>
    );
  }
  if (href.startsWith('#'))
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  const source = sources.get(normalizeWebUrl(href));
  if (source) return <CitationPill source={source} />;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" data-tooltip={webHostname(href)} {...rest}>
      {children}
    </a>
  );
};
