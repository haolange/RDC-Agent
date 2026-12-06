import { useMemo, type ComponentProps } from 'react';
import { MarkdownLink } from '../Markdown/MarkdownLink';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { MarkdownSourceProvider, type MarkdownSource } from '../Markdown/markdownSources';
import { renderInvestigationBlock, renderVerification } from './investigationSurfaceParts';
import { SurfaceActionButton } from './SurfaceActionButton';
import type { PresentationSurface, SurfaceActionItem } from '../presentation/presentationSurface';

type LinkProps = Pick<ComponentProps<typeof MarkdownLink>, 'children' | 'href'>;
/** Links in a report's prose stay links; a lone record link there is not a result card. */
const renderTextLink = (props: LinkProps) => <MarkdownLink {...props} />;
const NO_SOURCES: readonly MarkdownSource[] = [];

/** A visual report's prose; record links in it open in the reader, against the report's session. */
function VisualReportText({ sessionId, markdown }: { sessionId: string; markdown: string }) {
  return (
    <MarkdownSourceProvider sources={NO_SOURCES} sessionId={sessionId}>
      <MessageMarkdown content={markdown} renderLink={renderTextLink} />
    </MarkdownSourceProvider>
  );
}

/**
 * The surface a whole visual report is drawn on: the reading page, whose components can be copied and whose actions
 * run, or a print, laid out whole without either.
 */
export function useVisualReportSurface(sessionId: string, mode: 'page' | 'print'): PresentationSurface {
  return useMemo(
    () => ({
      sessionId,
      mode,
      renderText: (markdown: string) => <VisualReportText sessionId={sessionId} markdown={markdown} />,
      renderBlock: renderInvestigationBlock,
      renderVerification,
      ...(mode === 'page'
        ? { renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} /> }
        : {}),
    }),
    [sessionId, mode],
  );
}
