import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useI18n } from '../../../i18n';
import { cn } from '../../../lib/cn';
import { Button } from '../../../ui/Button';
import { fitLabel } from '../../../ui/charts/barChartLayout';
import { useChartWidth } from '../../../ui/charts/useChartWidth';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { usePresentationSurface } from '../../presentation/presentationSurface';
import { BlockData } from './BlockData';
import {
  foldGroups,
  initiallyFolded,
  lineage,
  NODE_HEIGHT,
  NODE_WIDTH,
  passGraphLayout,
  type PlacedNode,
} from './passGraphLayout';
import type { InvestigationBlockView } from '@shared/types/investigationVisualReport';

type PassGraphView = Extract<InvestigationBlockView, { type: 'passGraph' }>;

const MAX_HEIGHT = 440;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.25;
const LABEL_CHARS = 19;
const IDENTITY = { zoom: 1, x: 0, y: 0 };

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/** Zoom with the buttons, + and − on the focused frame, or a pinch (Ctrl + wheel); drag to pan; double-click to fit. */
function useGraphView(frame: RefObject<HTMLDivElement | null>) {
  const [view, setView] = useState(IDENTITY);
  const drag = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const zoom = useCallback(
    (factor: number) => setView((current) => ({ ...current, zoom: clampZoom(current.zoom * factor) })),
    [],
  );
  const reset = useCallback(() => setView(IDENTITY), []);
  useEffect(() => {
    const element = frame.current;
    if (!element) return undefined;
    // A plain wheel keeps scrolling the page; only a pinch, which arrives with Ctrl, zooms the graph.
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [frame, zoom]);
  const gestures = {
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === '+' || event.key === '=') zoom(ZOOM_STEP);
      else if (event.key === '-') zoom(1 / ZOOM_STEP);
      else if (event.key === '0') reset();
      else return;
      event.preventDefault();
    },
    onPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => {
      if (event.target !== event.currentTarget || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX, y: event.clientY, offsetX: view.x, offsetY: view.y };
    },
    onPointerMove: (event: ReactPointerEvent<SVGSVGElement>) => {
      const start = drag.current;
      if (!start) return;
      setView((current) => ({
        ...current,
        x: start.offsetX + event.clientX - start.x,
        y: start.offsetY + event.clientY - start.y,
      }));
    },
    onPointerUp: () => {
      drag.current = null;
    },
    onDoubleClick: (event: ReactMouseEvent<SVGSVGElement>) => {
      if (event.target === event.currentTarget) reset();
    },
  };
  return { view, zoom, reset, gestures };
}

function GraphNode({
  node,
  state,
  onActivate,
}: {
  node: PlacedNode;
  state: 'selected' | 'related' | 'dimmed' | 'idle';
  onActivate: (node: PlacedNode) => void;
}) {
  const { t } = useI18n();
  const label = node.members
    ? t('investigationReader.blocks.group', { group: node.label, count: node.members })
    : node.label;
  return (
    <g
      className={cn(
        'pass-graph-node',
        `is-${node.basis}`,
        node.members !== undefined && 'is-group',
        state !== 'idle' && `is-${state}`,
      )}
      transform={`translate(${node.x} ${node.y})`}
      role="button"
      tabIndex={0}
      aria-pressed={node.members ? undefined : state === 'selected'}
      aria-label={node.members ? t('investigationReader.blocks.expandGroup', { group: node.label }) : label}
      data-tooltip={label}
      onClick={() => onActivate(node)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onActivate(node);
      }}
    >
      <rect className="pass-graph-node-box" width={NODE_WIDTH} height={NODE_HEIGHT} rx={6} />
      <text
        className="pass-graph-node-label"
        x={NODE_WIDTH / 2}
        y={NODE_HEIGHT / 2}
        textAnchor="middle"
        dominantBaseline="middle"
      >
        {fitLabel(label, LABEL_CHARS)}
      </text>
    </g>
  );
}

function GraphLegend() {
  const { t } = useI18n();
  return (
    <div className="investigation-block-legend" aria-hidden="true">
      <span className="investigation-block-legend-item">
        <svg width={24} height={8} className="pass-graph-legend-mark">
          <line className="pass-graph-edge is-observed" x1={0} x2={24} y1={4} y2={4} />
        </svg>
        {t('investigationReader.blocks.observed')}
      </span>
      <span className="investigation-block-legend-item">
        <svg width={24} height={8} className="pass-graph-legend-mark">
          <line className="pass-graph-edge is-inferred" x1={0} x2={24} y1={4} y2={4} />
        </svg>
        {t('investigationReader.blocks.inferred')}
      </span>
    </div>
  );
}

/**
 * A pass graph the investigation reconstructed: passes left to right in dependency order, observed links solid and
 * reconstructed or inferred ones dashed. Selecting a pass lights up what feeds it and what it feeds; a large group
 * folds into one node until opened.
 */
export function PassGraphBlock({ view }: { view: PassGraphView }) {
  const { t } = useI18n();
  const interactive = usePresentationSurface().mode === 'page';
  const graph = useMemo(() => ({ nodes: view.nodes, edges: view.edges }), [view.nodes, view.edges]);
  const groups = useMemo(() => new Set(view.nodes.flatMap((node) => (node.group ? [node.group] : []))), [view.nodes]);
  const [folded, setFolded] = useState(() => initiallyFolded(graph));
  const [selected, setSelected] = useState<string | null>(null);
  const visible = useMemo(() => foldGroups(graph, folded), [graph, folded]);
  const layout = useMemo(() => passGraphLayout(visible.nodes, visible.edges), [visible]);
  const traced = useMemo(() => (selected ? lineage(visible.edges, selected) : null), [visible.edges, selected]);
  const { ref: frame, width } = useChartWidth<HTMLDivElement>();
  const { view: camera, zoom, reset, gestures } = useGraphView(frame);
  const arrowId = `pass-graph-arrow-${useId().replace(/:/g, '')}`;

  const fit = Math.min(1, width / layout.width, MAX_HEIGHT / layout.height);
  const height = Math.ceil(layout.height * fit);
  const scale = fit * camera.zoom;
  const offsetX = (width - layout.width * fit) / 2 + camera.x;

  const activate = (node: PlacedNode) => {
    if (node.members) {
      setFolded((current) => new Set([...current].filter((group) => group !== node.group)));
      setSelected(null);
    } else setSelected((current) => (current === node.id ? null : node.id));
  };
  const nodeState = (id: string) => {
    if (!traced) return 'idle';
    if (id === selected) return 'selected';
    return traced.upstream.has(id) || traced.downstream.has(id) ? 'related' : 'dimmed';
  };
  const edgeLit = (from: string, to: string) =>
    !traced ||
    (traced.upstream.has(from) && traced.upstream.has(to)) ||
    (traced.downstream.has(from) && traced.downstream.has(to));
  const labelOf = new Map(view.nodes.map((node) => [node.id, node.label]));

  return (
    <div className="presentation-figure investigation-pass-graph">
      <div className="presentation-block-title">
        {view.title}
        <span className="presentation-block-tag">{t('investigationReader.blocks.reconstructionCaveat')}</span>
      </div>
      {interactive ? (
        <div className="investigation-block-toolbar">
          <span className="investigation-block-hint">{t('investigationReader.blocks.traceHint')}</span>
          {groups.size ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setFolded(folded.size ? new Set() : new Set(groups));
                setSelected(null);
              }}
            >
              {t(folded.size ? 'investigationReader.blocks.unfoldGroups' : 'investigationReader.blocks.foldGroups')}
            </Button>
          ) : null}
          <IconButton
            label={t('app.imageViewer.zoomOut')}
            data-tooltip={t('app.imageViewer.zoomOut')}
            size="sm"
            disabled={camera.zoom <= MIN_ZOOM}
            onClick={() => zoom(1 / ZOOM_STEP)}
          >
            <Icon name="minus" />
          </IconButton>
          <IconButton
            label={t('investigationReader.blocks.resetView')}
            data-tooltip={t('investigationReader.blocks.resetView')}
            size="sm"
            onClick={reset}
          >
            <Icon name="refresh" />
          </IconButton>
          <IconButton
            label={t('app.imageViewer.zoomIn')}
            data-tooltip={t('app.imageViewer.zoomIn')}
            size="sm"
            disabled={camera.zoom >= MAX_ZOOM}
            onClick={() => zoom(ZOOM_STEP)}
          >
            <Icon name="plus" />
          </IconButton>
        </div>
      ) : null}
      <div
        ref={frame}
        className="investigation-pass-graph-frame"
        tabIndex={interactive ? 0 : undefined}
        aria-label={view.title}
        onKeyDown={interactive ? gestures.onKeyDown : undefined}
      >
        <svg
          className={cn('investigation-pass-graph-svg', interactive && 'is-interactive')}
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="group"
          aria-label={view.title}
          {...(interactive
            ? {
                onPointerDown: gestures.onPointerDown,
                onPointerMove: gestures.onPointerMove,
                onPointerUp: gestures.onPointerUp,
                onPointerCancel: gestures.onPointerUp,
                onDoubleClick: gestures.onDoubleClick,
              }
            : {})}
        >
          <defs>
            <marker
              id={arrowId}
              viewBox="0 0 8 8"
              refX={7}
              refY={4}
              markerWidth={7}
              markerHeight={7}
              orient="auto-start-reverse"
            >
              <path className="pass-graph-arrow" d="M0,0 L8,4 L0,8 z" />
            </marker>
          </defs>
          <g transform={`translate(${offsetX} ${camera.y}) scale(${scale})`}>
            {layout.edges.map((edge) => (
              <path
                key={`${edge.from}->${edge.to}`}
                className={cn('pass-graph-edge', `is-${edge.basis}`, !edgeLit(edge.from, edge.to) && 'is-dimmed')}
                d={edge.path}
                markerEnd={`url(#${arrowId})`}
              />
            ))}
            {layout.nodes.map((node) => (
              <GraphNode key={node.id} node={node} state={nodeState(node.id)} onActivate={activate} />
            ))}
          </g>
        </svg>
      </div>
      <GraphLegend />
      <BlockData
        caption={view.title}
        columns={[
          t('investigationReader.blocks.from'),
          t('investigationReader.blocks.to'),
          t('investigationReader.blocks.basis'),
        ]}
        rows={view.edges.map((edge) => [
          labelOf.get(edge.from) ?? edge.from,
          labelOf.get(edge.to) ?? edge.to,
          t(`investigationReader.blocks.${edge.basis}`),
        ])}
      />
    </div>
  );
}
