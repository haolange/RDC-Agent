import React, { useState } from 'react';
import { toolImageUriHash } from '@shared/types/sessionArtifact';
import { normalizeWebUrl, webHostname } from '@shared/utils/webUrl';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { parseSurfaceLink } from '@shared/types/surface';
import { Icon } from '../../ui/Icon';
import { ImageViewer } from '../../ui/ImageViewer';
import { OverflowFade } from '../../ui/OverflowFade';
import { PlainButton } from '../../ui/PlainButton';
import { FaviconImage } from '../FaviconImage';
import { useDocumentReader } from '../DocumentReader/documentReaderContext';
import { useInvestigationReader } from '../investigation/investigationReaderContext';
import { displayLocalPath, localReference, referenceFromDocument } from './localReference';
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

/** A project document an answer links to, as a chip that opens it in the reader in place. */
const DocumentLinkChip: React.FC<{ path: string; sessionId: string; label: string }> = ({ path, sessionId, label }) => {
  const openDocument = useDocumentReader();
  if (!openDocument) return <span>{label}</span>;
  return (
    <PlainButton
      className="markdown-local-chip"
      aria-haspopup="dialog"
      data-tooltip={displayLocalPath(path)}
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
  const hash = toolImageUriHash(path);
  const { media } = useMarkdownMedia(requested ? path : undefined, sessionId, hash ? 'sha256:' + hash : undefined);
  if (requested && media.status === 'unavailable') return <span>{label}</span>;
  const ready = media.status === 'ready' && media.kind === 'image';
  return (
    <>
      <PlainButton
        className="markdown-local-chip"
        aria-haspopup="dialog"
        data-tooltip={hash ? undefined : displayLocalPath(path)}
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

/** A versioned Investigation record, as a chip that opens it in the workbench's record reader. */
const RecordLinkChip: React.FC<{
  href: string;
  record: { artifactId: string; contentHash: string };
  sessionId: string;
  label: string;
}> = ({ href, record, sessionId, label }) => {
  const openRecord = useInvestigationReader();
  if (!openRecord) return <span>{label}</span>;
  return (
    <a
      className="markdown-local-chip"
      href={href}
      aria-haspopup="dialog"
      onClick={(event) => {
        event.preventDefault();
        // The transcript may remount the chip while the record is open; focus returns to whichever chip names it then.
        openRecord({ sessionId, ...record, refocusSelector: `a.markdown-local-chip[href="${CSS.escape(href)}"]` });
      }}
    >
      <Icon name="artifact" size={14} />
      <OverflowFade className="markdown-citation-label" text={label} />
    </a>
  );
};

/**
 * Versioned records and project documents open in the app's readers and project images in the image viewer, all as
 * chips; any other local file and a chat surface named inside a sentence stay text, since nothing here opens them. Footnotes stay on this page, visited sources
 * become citations and web links open outside the app under the main process's URL policy.
 */
export const MarkdownLink: React.FC<AnchorProps> = ({ href, children, node: _node, ...rest }) => {
  const { sources, sessionId, documentPath } = useMarkdownSourceScope();
  if (!href) return <span>{children}</span>;
  if (toolImageUriHash(href)) {
    const label = flattenMarkdownText(children);
    return sessionId && label && label !== href ? (
      <ImageLinkChip key={href} path={href} sessionId={sessionId} label={label} />
    ) : null;
  }
  const record = parseInvestigationRecordLink(href);
  if (record) {
    if (!sessionId) return <span>{children}</span>;
    return <RecordLinkChip href={href} record={record} sessionId={sessionId} label={flattenMarkdownText(children)} />;
  }
  // A chat surface shows only where its link stands alone in a paragraph; inside a sentence it is the link's text.
  if (parseSurfaceLink(href)) return <span>{children}</span>;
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
    const label = flattenMarkdownText(children) || displayLocalPath(path);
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
