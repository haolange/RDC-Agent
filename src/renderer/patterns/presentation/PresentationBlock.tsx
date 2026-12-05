import { useI18n } from '../../i18n';
import { InlineError } from '../../ui/InlineError';
import { MarkdownMermaid } from '../Markdown/MarkdownMermaid';
import { BlockFrame } from './BlockFrame';
import { ChartBlock } from './ChartBlock';
import { ImageBlock, ImageCompareBlock } from './ImageBlocks';
import { MetricBlock } from './MetricBlock';
import { TableBlock } from './TableBlock';
import { usePresentationSurface } from './presentationSurface';
import type { PresentationSlot } from '@shared/types/presentationBlocks';
import './presentation.css';

/** A block's prose, drawn by the surface's owner. */
function TextBlock({ markdown }: { markdown: string }) {
  const { renderText } = usePresentationSurface();
  if (!renderText) throw new Error('A text block was laid out on a surface that holds no text');
  return <>{renderText(markdown)}</>;
}

/** One resolved block in its frame; a pair of columns lays out its blocks side by side, each in its own frame. */
export function PresentationBlock({ slot }: { slot: PresentationSlot }) {
  const { t } = useI18n();
  const { view, path } = slot;
  switch (view.type) {
    case 'columns':
      return (
        <div className="presentation-columns">
          <div className="presentation-columns-grid">
            {view.columns.map((column, index) => (
              <div key={index} className="presentation-column">
                {column.map((item) => (
                  <PresentationBlock key={item.path} slot={item} />
                ))}
              </div>
            ))}
          </div>
        </div>
      );
    case 'unreadable':
      return (
        <BlockFrame path={path}>
          <InlineError detail={`${path}: ${view.reason}`}>{t('presentation.unreadable')}</InlineError>
        </BlockFrame>
      );
    case 'text':
      return (
        <BlockFrame path={path} className="presentation-text">
          <TextBlock markdown={view.markdown} />
        </BlockFrame>
      );
    case 'diagram':
      return (
        <BlockFrame path={path} className="presentation-figure">
          <div className="presentation-block-title">
            {view.title}
            <span className="presentation-block-tag">{t('presentation.schematic')}</span>
          </div>
          <MarkdownMermaid source={view.mermaid} />
        </BlockFrame>
      );
    case 'metric':
      return (
        <BlockFrame path={path}>
          <MetricBlock view={view} />
        </BlockFrame>
      );
    case 'image':
      return (
        <BlockFrame path={path}>
          <ImageBlock view={view} />
        </BlockFrame>
      );
    case 'imageCompare':
      return (
        <BlockFrame path={path}>
          <ImageCompareBlock view={view} />
        </BlockFrame>
      );
    case 'chart':
      return (
        <BlockFrame path={path}>
          <ChartBlock view={view} />
        </BlockFrame>
      );
    case 'table':
      return (
        <BlockFrame path={path}>
          <TableBlock view={view} />
        </BlockFrame>
      );
  }
}
