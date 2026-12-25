import React, { useMemo } from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { isSessionArtifactUri, isToolImageUri } from '@shared/types/sessionArtifact';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { parseSurfaceLink } from '@shared/types/surface';
import { useI18n } from '../../i18n';
import { Icon, type IconName } from '../../ui/Icon';
import { ImageCompare } from '../../ui/ImageCompare';
import { usePresentationImage } from '../presentation/usePresentationImage';
import { normalizeAssistantMarkdown } from './normalizeAssistantMarkdown';
import { splitMarkdownBlocks } from './markdownBlocks';
import { MarkdownCodeBlock } from './MarkdownCodeBlock';
import { MarkdownMermaid } from './MarkdownMermaid';
import { MarkdownLink } from './MarkdownLink';
import { MarkdownParagraph } from './MarkdownParagraph';
import { useMarkdownSourceScope } from './markdownSources';
import {
  type AnswerPair,
  answerImagePair,
  combineRecordCaptions,
  MarkdownCardScope,
  MarkdownNestedRenderer,
  MarkdownSurfaceScope,
} from './markdownRecordLink';
import { MarkdownGallery, MarkdownMedia } from './MarkdownMedia';
import { flattenMarkdownText } from './markdownText';
import { useMarkdownEnhancers } from './markdownEnhancers';
import { rehypeOpenFence } from './rehypeOpenFence';
import { remarkCallouts, type CalloutKind } from './remarkCallouts';
import { parseCodeFence, remarkCodeFenceTitle } from './codeFence';
import type { Components, Options } from 'react-markdown';
import 'katex/dist/katex.min.css';
import './markdown-rich.css';

interface MessageMarkdownProps {
  content: string;
  /** Reasoning preserves the Markdown supplied by the provider. */
  preserveSource?: boolean;
  /** Skip KaTeX / math while the source is still streaming; only closed code blocks are highlighted. */
  deferHeavyPlugins?: boolean;
  renderImage?: (props: { src?: string; alt?: string }) => React.ReactNode;
  renderLink?: (props: Pick<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href'>) => React.ReactNode;
  /** Clipped excerpts must not contain unreachable links or code actions. */
  interactive?: boolean;
}

const STREAMING_REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [
  remarkGfm,
  remarkCallouts,
  remarkCodeFenceTitle,
];
const FULL_REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [
  remarkGfm,
  remarkMath,
  remarkCallouts,
  remarkCodeFenceTitle,
];

const CALLOUT_ICONS: Record<CalloutKind, IconName> = {
  note: 'info',
  tip: 'spark',
  important: 'lightning',
  warning: 'warning',
  caution: 'error',
};

/**
 * Local destinations have distinct readers: drive paths survive for media and project links, records for the reader and
 * chat surfaces for the answer to show in place.
 */
const urlTransform: NonNullable<Options['urlTransform']> = (url, key) =>
  /^[a-z]:[\\/]/i.test(url) ||
  (key === 'src' && isSessionArtifactUri(url)) ||
  (key === 'href' && (parseInvestigationRecordLink(url) || parseSurfaceLink(url) || isToolImageUri(url)))
    ? url
    : defaultUrlTransform(url);

type CodeElement = React.ReactElement<{ className?: string; children?: React.ReactNode }>;
type PreNode = { children?: Array<{ tagName?: string; data?: { meta?: unknown } }> };

const Callout: React.FC<{ kind: CalloutKind; children: React.ReactNode }> = ({ kind, children }) => {
  const { t } = useI18n();
  return (
    <div className={`markdown-callout is-${kind}`} role="note">
      <span className="markdown-callout-title">
        <Icon name={CALLOUT_ICONS[kind]} size={16} />
        {t(`chat.markdownCallout.${kind}`)}
      </span>
      {children}
    </div>
  );
};

function createMarkdownComponents(
  renderImage: MessageMarkdownProps['renderImage'],
  renderLink: MessageMarkdownProps['renderLink'],
  interactive: boolean,
): Components {
  return {
    p: MarkdownParagraph,
    a: (props) =>
      renderLink ? renderLink(props) : interactive ? <MarkdownLink {...props} /> : <span>{props.children}</span>,
    img: ({ src, alt }) => {
      const source = typeof src === 'string' ? src : undefined;
      if (renderImage) return renderImage({ src: source, alt });
      return interactive ? <MarkdownMedia src={source} alt={alt} /> : null;
    },
    blockquote: ({ children, ...props }) => {
      const kind = (props as Record<string, unknown>)['data-callout'] as CalloutKind | undefined;
      return kind ? <Callout kind={kind}>{children}</Callout> : <blockquote>{children}</blockquote>;
    },
    table: ({ children }) => (
      <div className="markdown-table-scroll">
        <table>{children}</table>
      </div>
    ),
    input: (props) => {
      if (props.type === 'checkbox') {
        return (
          <input
            type="checkbox"
            className="markdown-task-checkbox"
            checked={Boolean(props.checked)}
            disabled
            readOnly
          />
        );
      }
      return <input {...props} />;
    },
    pre: ({ children, node }) => {
      if (!interactive) return <pre>{children}</pre>;
      const codeElement = React.Children.toArray(children).find(
        (child): child is CodeElement => React.isValidElement(child) && child.type === 'code',
      );
      if (!codeElement) return <pre>{children}</pre>;

      const { className, children: codeChildren } = codeElement.props;
      const streamedLanguage = (codeElement.props as Record<string, unknown>)['data-language'];
      const meta = (node as PreNode | undefined)?.children?.find((child) => child.tagName === 'code')?.data?.meta;
      const fence = parseCodeFence(className, meta);
      const language = fence.language || (typeof streamedLanguage === 'string' ? streamedLanguage : '');
      const code = flattenMarkdownText(codeChildren).replace(/\n$/, '');

      if (language === 'mermaid') return <MarkdownMermaid source={code} />;
      return (
        <MarkdownCodeBlock language={language} fileName={fence.fileName} code={code}>
          <code className={className}>{codeChildren}</code>
        </MarkdownCodeBlock>
      );
    },
  };
}

function AnswerComparison({ sessionId, pair }: { sessionId: string; pair: AnswerPair }) {
  const { t } = useI18n();
  const before = usePresentationImage(sessionId, pair.before, pair.before.label);
  const after = usePresentationImage(sessionId, pair.after, pair.after.label);
  return (
    <ImageCompare
      className="answer-comparison"
      before={before}
      after={after}
      title={t('investigationReader.compareTitle')}
    />
  );
}

interface MarkdownBlockProps {
  source: string;
  remarkPlugins: NonNullable<Options['remarkPlugins']>;
  rehypePlugins: NonNullable<Options['rehypePlugins']>;
  components: Components;
  remarkRehypeOptions: Options['remarkRehypeOptions'];
}

/** One top-level block; a finished block keeps its text and props, so a streaming answer re-parses only its tail. */
const MarkdownBlock = React.memo(function MarkdownBlock({
  source,
  remarkPlugins,
  rehypePlugins,
  components,
  remarkRehypeOptions,
}: MarkdownBlockProps) {
  return (
    <Markdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
      urlTransform={urlTransform}
      remarkRehypeOptions={remarkRehypeOptions}
    >
      {source}
    </Markdown>
  );
});

/**
 * Shared Markdown renderer for assistant answers, Work Process commentary, Plan previews, optional user bubbles,
 * Composer preview and knowledge cards.
 *
 * Raw HTML stays disabled (react-markdown default). Links to pages the turn read render as citation pills; other
 * links open outside the app. Images and video resolve through controlled channels into object URLs. Mermaid and KaTeX
 * are opt-in via fenced / math syntax.
 */
const MessageMarkdownInner: React.FC<MessageMarkdownProps> = ({
  content,
  preserveSource = false,
  deferHeavyPlugins = false,
  renderImage,
  renderLink,
  interactive = true,
}) => {
  const { t } = useI18n();
  // A block keeps the same identity on completion, including disclosures, Mermaid and media state.
  const { sessionId } = useMarkdownSourceScope();
  const cards = interactive && !deferHeavyPlugins && !renderLink;
  const blocks = useMemo(() => {
    const result = splitMarkdownBlocks(preserveSource ? content : normalizeAssistantMarkdown(content));
    if (cards && sessionId && !preserveSource) combineRecordCaptions(result);
    return result;
  }, [content, preserveSource, cards, sessionId]);
  const comparisons = useMemo(
    () =>
      blocks.map(({ source, completeThrough }) =>
        sessionId &&
        interactive &&
        !renderLink &&
        !renderImage &&
        (!deferHeavyPlugins || completeThrough >= source.length)
          ? answerImagePair(source)
          : null,
      ),
    [blocks, sessionId, interactive, renderLink, renderImage, deferHeavyPlugins],
  );
  const components = useMemo(
    () => createMarkdownComponents(renderImage, renderLink, interactive),
    [renderImage, renderLink, interactive],
  );
  const enhancers = useMarkdownEnhancers();
  const rehypePlugins = useMemo<NonNullable<Options['rehypePlugins']>>(
    () =>
      deferHeavyPlugins
        ? [rehypeOpenFence, ...(enhancers?.streamingRehypePlugins ?? [])]
        : (enhancers?.fullRehypePlugins ?? []),
    [deferHeavyPlugins, enhancers],
  );
  const remarkRehypeOptions = useMemo(
    () => ({
      footnoteLabel: t('chat.markdownFootnotes'),
      footnoteBackLabel: t('chat.markdownFootnoteBack'),
    }),
    [t],
  );

  // A chat surface shows as soon as its block is complete: once the answer ends, or another block follows it.
  const surfaces = interactive && !renderLink;

  return (
    <div className="markdown-body">
      <MarkdownNestedRenderer.Provider value={renderNestedMarkdown}>
        <MarkdownCardScope.Provider value={cards ? comparisons.filter((pair) => pair !== null) : null}>
          <MarkdownGallery>
            {blocks.map(({ source, completeThrough }, index) =>
              comparisons[index] && sessionId ? (
                <AnswerComparison key={index} sessionId={sessionId} pair={comparisons[index]} />
              ) : (
                <MarkdownSurfaceScope.Provider
                  // Newly streamed definitions may join the reference-bearing tail, keeping the independent prefix.
                  key={index}
                  value={surfaces ? (deferHeavyPlugins ? completeThrough : Number.POSITIVE_INFINITY) : 0}
                >
                  <MarkdownBlock
                    source={source}
                    remarkPlugins={deferHeavyPlugins ? STREAMING_REMARK_PLUGINS : FULL_REMARK_PLUGINS}
                    rehypePlugins={rehypePlugins}
                    components={components}
                    remarkRehypeOptions={remarkRehypeOptions}
                  />
                </MarkdownSurfaceScope.Provider>
              ),
            )}
          </MarkdownGallery>
        </MarkdownCardScope.Provider>
      </MarkdownNestedRenderer.Provider>
    </div>
  );
};

export const MessageMarkdown = React.memo(MessageMarkdownInner);

type LinkProps = Pick<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'children' | 'href'>;
const renderNestedLink = (props: LinkProps) => <MarkdownLink {...props} />;
/** Prose nested in an answer, such as a chat surface's text: links stay chips, nothing becomes a card or a surface. */
const renderNestedMarkdown = (markdown: string) => <MessageMarkdown content={markdown} renderLink={renderNestedLink} />;

export default MessageMarkdown;
