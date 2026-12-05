import { useMemo, type ComponentProps } from 'react';
import { MarkdownLink } from '../Markdown/MarkdownLink';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { MarkdownSourceProvider, type MarkdownSource } from '../Markdown/markdownSources';
import { InvestigationBlock, isInvestigationBlock } from './blocks/InvestigationBlock';
import type { PresentationSurface } from '../presentation/presentationSurface';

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

/** A visual report's own blocks: main resolves only presentation and investigation blocks into a report. */
function renderInvestigationBlock(view: { type: string }) {
  if (!isInvestigationBlock(view)) throw new Error(`A visual report holds no ${view.type} block`);
  return <InvestigationBlock view={view} />;
}

/** The surface a whole visual report is drawn on: the reading page with block actions, or a print without them. */
export function useVisualReportSurface(sessionId: string, actions: boolean): PresentationSurface {
  return useMemo(
    () => ({
      sessionId,
      actions,
      compact: false,
      renderText: (markdown: string) => <VisualReportText sessionId={sessionId} markdown={markdown} />,
      renderBlock: renderInvestigationBlock,
    }),
    [sessionId, actions],
  );
}
