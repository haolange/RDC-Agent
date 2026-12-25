import { Fragment } from 'react';
import {
  SURFACE_LAYOUT_TYPES,
  SURFACE_NODE_TYPES,
  type SurfaceNodeView,
  type SurfaceView,
} from '@shared/types/surface';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { InlineError } from '../../ui/InlineError';
import { MarkdownMermaid } from '../Markdown/MarkdownMermaid';
import { SimulationBlock } from './SimulationBlock';
import { BlockFrame } from './BlockFrame';
import { ChartBlock } from './ChartBlock';
import { ImageBlock, ImageCompareBlock } from './ImageBlocks';
import { MetricBlock } from './MetricBlock';
import { usePresentationSurface } from './presentationSurface';
import { SurfaceLayout } from './SurfaceLayout';
import { SurfaceBadges, SurfaceCallout, SurfaceHeading, SurfaceText } from './SurfaceText';
import { TableBlock } from './TableBlock';
import { ValueTableBlock } from './ValueTableBlock';
import './presentation.css';
import './surface.css';

type AnyView = SurfaceView<{ type: string }>;
type LeafView = Exclude<SurfaceNodeView, { type: (typeof SURFACE_LAYOUT_TYPES)[number] }>;

const SURFACE_TYPES: ReadonlySet<string> = new Set(SURFACE_NODE_TYPES);
const LAYOUT_TYPES: ReadonlySet<string> = new Set(SURFACE_LAYOUT_TYPES);

/** A node of the surface owner's domain, drawn by the owner inside the presentation frame. */
function DomainNode({ view }: { view: { type: string } }) {
  const { renderBlock } = usePresentationSurface();
  if (!renderBlock) throw new Error(`A ${view.type} component was laid out on a surface that draws no domain nodes`);
  return <>{renderBlock(view)}</>;
}

function SurfaceActions({ items }: { items: Extract<LeafView, { type: 'actions' }>['items'] }) {
  const { renderAction } = usePresentationSurface();
  if (!renderAction) return null;
  return (
    <div className="surface-actions">
      {items.map((item, index) => (
        <Fragment key={`${index}:${item.label}`}>{renderAction(item)}</Fragment>
      ))}
    </div>
  );
}

/** A leaf node; headings, badges and actions stand bare, every other leaf in its own frame. */
function SurfaceLeaf({ path, view }: { path: string; view: LeafView }) {
  const { t } = useI18n();
  switch (view.type) {
    case 'simulation':
      return (
        <BlockFrame path={path}>
          <SimulationBlock model={view} path={path} />
        </BlockFrame>
      );
    case 'heading':
      return <SurfaceHeading view={view} />;
    case 'badges':
      return <SurfaceBadges view={view} />;
    case 'actions':
      return <SurfaceActions items={view.items} />;
    case 'unreadable':
      return (
        <BlockFrame path={path}>
          <InlineError detail={`${path}: ${view.reason}`}>{t('presentation.unreadable')}</InlineError>
        </BlockFrame>
      );
    case 'text':
      return (
        <BlockFrame path={path} className="presentation-text">
          <SurfaceText view={view} />
        </BlockFrame>
      );
    case 'callout':
      return (
        <BlockFrame path={path}>
          <SurfaceCallout view={view} />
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
    case 'stat':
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
    case 'valueTable':
      return (
        <BlockFrame path={path}>
          <ValueTableBlock view={view} />
        </BlockFrame>
      );
  }
}

/** One node by id: a layout lays out its children through this same component; a leaf stands in its frame. */
function SurfaceNode({ surface, id }: { surface: AnyView; id: string }) {
  const view = surface.nodes[id];
  if (!view) throw new Error(`The surface lays out ${id}, which it does not hold`);
  const path = `components/${id}`;
  if (!SURFACE_TYPES.has(view.type))
    return (
      <BlockFrame path={path}>
        <DomainNode view={view} />
      </BlockFrame>
    );
  const node = view as SurfaceNodeView;
  if (LAYOUT_TYPES.has(node.type))
    return (
      <SurfaceLayout
        view={node as Extract<SurfaceNodeView, { type: (typeof SURFACE_LAYOUT_TYPES)[number] }>}
        renderChild={(child) => <SurfaceNode key={child} surface={surface} id={child} />}
      />
    );
  return <SurfaceLeaf path={path} view={node as LeafView} />;
}

/**
 * A resolved surface: the tree from its root, or with `only` just those nodes in that order, as a chat card shows a
 * report's highlights (headline numbers side by side, an image pair or a chart across the width). Nodes of the owner's
 * domain are drawn by the surface's `renderBlock`.
 */
export function SurfaceRenderer({ view, only }: { view: AnyView; only?: readonly string[] }) {
  if (!only) return <SurfaceNode surface={view} id={view.root} />;
  return (
    <div className="surface-highlights">
      {only.map((id) => (
        <div key={id} className={cn('surface-highlight', view.nodes[id]?.type !== 'stat' && 'is-wide')}>
          <SurfaceNode surface={view} id={id} />
        </div>
      ))}
    </div>
  );
}
