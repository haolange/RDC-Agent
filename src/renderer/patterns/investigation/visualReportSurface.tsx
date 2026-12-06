import { useMemo, type ComponentProps } from 'react';
import { VERIFICATION_LEVELS } from '@shared/types/renderdocInvestigation';
import { MarkdownLink } from '../Markdown/MarkdownLink';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { MarkdownSourceProvider, type MarkdownSource } from '../Markdown/markdownSources';
import { Badge } from '../../ui/Badge';
import { useI18n } from '../../i18n';
import { InvestigationBlock, isInvestigationBlock } from './blocks/InvestigationBlock';
import { SurfaceActionButton } from './SurfaceActionButton';
import type { PresentationMode, PresentationSurface, SurfaceActionItem } from '../presentation/presentationSurface';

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

/** A visual report's own components: main resolves only surface and investigation components into a report. */
function renderInvestigationBlock(view: { type: string }) {
  if (!isInvestigationBlock(view)) throw new Error(`A visual report holds no ${view.type} component`);
  return <InvestigationBlock view={view} />;
}

const LEVELS: ReadonlySet<string> = new Set(VERIFICATION_LEVELS);

/** A callout's claim verification, as the review page names it. */
function VerificationBadge({ level }: { level: string }) {
  const { t } = useI18n();
  if (!LEVELS.has(level)) throw new Error(`${level} is not a verification level`);
  return (
    <Badge variant="outline">
      {t(`investigationReader.report.verification.${level as (typeof VERIFICATION_LEVELS)[number]}`)}
    </Badge>
  );
}

/**
 * The surface a whole visual report is drawn on: the reading page, whose components can be copied and whose actions
 * run, or a print, laid out whole without either.
 */
export function useVisualReportSurface(
  sessionId: string,
  mode: Exclude<PresentationMode, 'card'>,
): PresentationSurface {
  return useMemo(
    () => ({
      sessionId,
      mode,
      renderText: (markdown: string) => <VisualReportText sessionId={sessionId} markdown={markdown} />,
      renderBlock: renderInvestigationBlock,
      renderVerification: (level: string) => <VerificationBadge level={level} />,
      ...(mode === 'page'
        ? { renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} /> }
        : {}),
    }),
    [sessionId, mode],
  );
}
