import { type ReactNode } from 'react';
import { cn } from '../../lib/cn';
import './DonutChart.css';

export interface DonutSegment {
  id: string;
  value: number;
  /** Names the segment in its tooltip, as `label · value`. */
  title: string;
}

export interface DonutChartProps {
  segments: readonly DonutSegment[];
  /** The whole the ring stands for; what the segments leave of it stays an empty track. */
  total: number;
  /** What the hole says, such as the share used; the ring itself carries no text. */
  center: ReactNode;
  /** Read by assistive technology in place of the ring. */
  label: string;
  /** The segment lit together with a row beside the chart; the others dim. */
  activeId?: string | null;
  onActiveChange?: (id: string | null) => void;
  className?: string;
}

const SIZE = 120;
const RADIUS = 50;
const STROKE = 14;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** The surface gap between neighbouring segments, in ring units. */
const GAP = 2;

/**
 * A ring of segments over a track, starting at the top and running clockwise in the order given. Neighbouring
 * segments keep a 2px gap of surface between them; a segment too small to hold the gap is drawn without it. Each
 * segment wears the hue its consumer assigns through `--ui-donut-tone` on `[data-segment]`.
 */
export function DonutChart({
  segments,
  total,
  center,
  label,
  activeId = null,
  onActiveChange,
  className,
}: DonutChartProps) {
  const drawn = total > 0 ? segments.filter((segment) => segment.value > 0) : [];
  let start = 0;
  const arcs = drawn.map((segment) => {
    const length = Math.min(CIRCUMFERENCE - start, (segment.value / total) * CIRCUMFERENCE);
    const visible = drawn.length > 1 && length > GAP * 2 ? length - GAP : length;
    const arc = { segment, offset: -start, visible };
    start += length;
    return arc;
  });
  return (
    <div
      className={cn('ui-donut', activeId !== null && 'has-active', className)}
      role="img"
      aria-label={label}
      onPointerLeave={onActiveChange ? () => onActiveChange(null) : undefined}
    >
      <svg className="ui-donut-svg" viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
        <circle className="ui-donut-track" cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} strokeWidth={STROKE} />
        <g transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}>
          {arcs.map(({ segment, offset, visible }) => (
            <circle
              key={segment.id}
              className={cn('ui-donut-segment', activeId === segment.id && 'is-active')}
              data-segment={segment.id}
              data-tooltip={segment.title}
              aria-hidden="true"
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              strokeWidth={STROKE}
              strokeDasharray={`${visible} ${CIRCUMFERENCE - visible}`}
              strokeDashoffset={offset}
              onPointerEnter={onActiveChange ? () => onActiveChange(segment.id) : undefined}
            />
          ))}
        </g>
      </svg>
      <div className="ui-donut-center">{center}</div>
    </div>
  );
}
