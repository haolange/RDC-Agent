import React, { useMemo, useState } from 'react';
import { normalizeWebUrl, webHostname } from '@shared/utils/webUrl';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { Icon } from '../../ui/Icon';
import { ImageViewer } from '../../ui/ImageViewer';
import { OverflowFade } from '../../ui/OverflowFade';
import { PlainButton } from '../../ui/PlainButton';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { FaviconImage } from '../FaviconImage';
import { useDocumentReader } from '../DocumentReader/documentReaderContext';
import { InvestigationPreview } from '../investigation/InvestigationPreview';
import { localReference, referenceFromDocument } from './localReference';
import { useMarkdownSourceScope, type MarkdownSource } from './markdownSources';
import { flattenMarkdownText } from './markdownText';
import { useMarkdownMedia } from './useMarkdownMedia';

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

const displayPath = (path: string) => {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
};

/** A project document an answer links to, as a chip that opens it in the reader in place. */
const DocumentLinkChip: React.FC<{ path: string; sessionId: string; label: string }> = ({ path, sessionId, label }) => {
  const openDocument = useDocumentReader();
  if (!openDocument) return <span>{label}</span>;
  return (
    <PlainButton
      className="markdown-local-chip"
      aria-haspopup="dialog"
      data-tooltip={displayPath(path)}
      onClick={(event) => openDocument({ sessionId, path, trigger: event.currentTarget })}
    >
      <Icon name="file-text" size={14} />
      <OverflowFade className="markdown-citation-label" text={label} />
    </PlainButton>
  );
};

/** A project image an answer links to rather than embeds: the chip opens it in the image viewer. */
const ImageLinkChip: React.FC<{ path: string; sessionId: string; label: string }> = ({ path, sessionId, label }) => {
  const [viewing, setViewing] = useState(false);
  const [requested, setRequested] = useState(false);
  const { media } = useMarkdownMedia(requested ? path : undefined, sessionId);
  if (requested && media.status === 'unavailable') return <span>{label}</span>;
  const ready = media.status === 'ready' && media.kind === 'image';
  return (
    <>
      <PlainButton
        className="markdown-local-chip"
        aria-haspopup="dialog"
        data-tooltip={displayPath(path)}
        onClick={() => {
          setRequested(true);
          setViewing(true);
        }}
      >
        <Icon name="image" size={14} />
        <OverflowFade className="markdown-citation-label" text={label} />
      </PlainButton>
      <ImageViewer
        open={viewing && ready}
        items={ready ? [{ src: media.url, title: label }] : []}
        index={0}
        onIndexChange={() => undefined}
        onClose={() => setViewing(false)}
      />
    </>
  );
};

/** A versioned Investigation record, as a chip that opens the current session's record reader. */
const RecordLinkChip: React.FC<{
  href: string;
  record: { artifactId: string; contentHash: string };
  sessionId: string;
  label: string;
}> = ({ href, record, sessionId, label }) => {
  const [opened, setOpened] = useState(false);
  // The transcript may remount the chip while the record is open; focus returns to whichever chip names it then.
  const returnFocus = useMemo(() => liveFocusTarget(`a.markdown-local-chip[href="${CSS.escape(href)}"]`), [href]);
  return (
    <>
      <a
        className="markdown-local-chip"
        href={href}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.preventDefault();
          setOpened(true);
        }}
      >
        <Icon name="artifact" size={14} />
        <OverflowFade className="markdown-citation-label" text={label} />
      </a>
      {opened ? (
        <InvestigationPreview
          sessionId={sessionId}
          row={record}
          onClose={() => setOpened(false)}
          fallbackFocusRef={returnFocus}
        />
      ) : null}
    </>
  );
};

/**
 * Versioned records and project documents open in the app's readers and project images in the image viewer, all as
 * chips; any other local file stays text, since nothing here opens it. Footnotes stay on this page, visited sources
 * become citations and web links open outside the app under the main process's URL policy.
 */
export const MarkdownLink: React.FC<AnchorProps> = ({ href, children, node: _node, ...rest }) => {
  const { sources, sessionId, documentPath } = useMarkdownSourceScope();
  if (!href) return <span>{children}</span>;
  const record = parseInvestigationRecordLink(href);
  if (record) {
    if (!sessionId) return <span>{children}</span>;
    return (
      <RecordLinkChip
        key={`${sessionId}|${href}`}
        href={href}
        record={record}
        sessionId={sessionId}
        label={flattenMarkdownText(children)}
      />
    );
  }
  if (href.startsWith('#'))
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  const local = localReference(href);
  if (local) {
    if (!sessionId || local.kind === 'other') return <span>{children}</span>;
    const path = referenceFromDocument(local.path, documentPath);
    const label = flattenMarkdownText(children) || displayPath(path);
    return local.kind === 'document' ? (
      <DocumentLinkChip path={path} sessionId={sessionId} label={label} />
    ) : (
      <ImageLinkChip key={`${sessionId}|${path}`} path={path} sessionId={sessionId} label={label} />
    );
  }
  const source = sources.get(normalizeWebUrl(href));
  if (source) return <CitationPill source={source} />;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" data-tooltip={webHostname(href)} {...rest}>
      {children}
    </a>
  );
};
