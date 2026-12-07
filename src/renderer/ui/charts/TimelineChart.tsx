import { cn } from '../../lib/cn';
import { useUiLabels } from '../../lib/useUiLabels';
import { ChartDataDisclosure } from './ChartDataDisclosure';
import { fitLabel } from './barChartLayout';
import { timelineLayout, type TimelineSpan } from './timelineLayout';
import { useChartWidth } from './useChartWidth';
import type { ChartFormatters, ChartSeries } from './chartTypes';
import './charts.css';

export interface TimelineChartProps {
  title: string;
  /** Heads the label column of the data table, e.g.「Pass」. */
  categoryHeader: string;
  spans: readonly TimelineSpan[];
  format: ChartFormatters;
  /** Offers the numbers as a table behind "show data"; a preview whose full figure is one click away leaves it out. */
  dataTable?: boolean;
  className?: string;
}

/** Spans on one shared axis, one row each: where each starts and ends, with both values on hover and in the table. */
export function TimelineChart({
  title,
  categoryHeader,
  spans,
  format,
  dataTable = true,
  className,
}: TimelineChartProps) {
  const labels = useUiLabels().chart;
  const { ref, width } = useChartWidth<HTMLDivElement>();
  const layout = timelineLayout(width, spans);
  const tableSeries: ChartSeries[] = [
    { id: 'start', label: labels.start, tone: 'series-1', values: spans.map((span) => ({ value: span.start })) },
    { id: 'end', label: labels.end, tone: 'series-1', values: spans.map((span) => ({ value: span.end })) },
  ];

  return (
    <figure className={cn('ui-chart', className)}>
      <div ref={ref} className="ui-chart-frame">
        <svg
          className="ui-chart-svg"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label={title}
        >
          {layout.ticks.map((tick) => (
            <g key={tick.value}>
              <line className="ui-chart-grid" x1={tick.x} x2={tick.x} y1={layout.plot.top} y2={layout.plot.bottom} />
              <text className="ui-chart-tick" x={tick.x} y={layout.height - 6} textAnchor="middle">
                {format.tick(tick.value)}
              </text>
            </g>
          ))}
          {format.unit && (
            <text className="ui-chart-tick" x={layout.width} y={layout.height - 6} textAnchor="end">
              {format.unit}
            </text>
          )}
          {layout.rows.map((row, index) => (
            <g key={`${index}:${row.label}`} className="is-tone-series-1">
              <text
                className="ui-chart-category"
                x={layout.plot.left - 8}
                y={row.centerY}
                textAnchor="end"
                dominantBaseline="middle"
              >
                {fitLabel(row.label, layout.labelChars)}
              </text>
              <rect
                className="ui-chart-span"
                x={row.x}
                y={row.y}
                width={row.width}
                height={row.height}
                rx={Math.min(4, row.height / 2, row.width / 2)}
              />
              <rect
                className="ui-chart-hit"
                x={layout.plot.left}
                y={row.hitY}
                width={layout.plot.right - layout.plot.left}
                height={row.hitHeight}
                data-tooltip={`${row.label}: ${format.value(row.start)} – ${format.value(row.end)}`}
                aria-hidden="true"
              />
            </g>
          ))}
        </svg>
      </div>
      {dataTable && (
        <ChartDataDisclosure
          caption={title}
          categoryHeader={categoryHeader}
          categories={spans.map((span) => span.label)}
          series={tableSeries}
          format={format}
        />
      )}
    </figure>
  );
}
