import { cn } from '../../lib/cn';
import { ChartDataDisclosure } from './ChartDataDisclosure';
import { ChartLegend } from './ChartLegend';
import { fitLabel } from './barChartLayout';
import { lineChartLayout } from './lineChartLayout';
import { useChartWidth } from './useChartWidth';
import type { ChartFormatters, ChartSeries } from './chartTypes';
import './charts.css';

export interface LineChartProps {
  /** Names what is plotted; the chart's accessible name and the data table's caption. */
  title: string;
  /** Heads the category column of the data table, e.g.「帧」. */
  categoryHeader: string;
  categories: readonly string[];
  series: readonly ChartSeries[];
  format: ChartFormatters;
  /** Offers the numbers as a table behind "show data"; a preview whose full figure is one click away leaves it out. */
  dataTable?: boolean;
  className?: string;
}

/**
 * Values over an ordered category, one 2px line per series from a zero baseline; a missing value breaks its line.
 * Markers while few points are shown, a crosshair with every series' value on hover, a legend from two series up and
 * the same numbers behind "show data".
 */
export function LineChart({
  title,
  categoryHeader,
  categories,
  series,
  format,
  dataTable = true,
  className,
}: LineChartProps) {
  const { ref, width } = useChartWidth<HTMLDivElement>();
  const layout = lineChartLayout(width, categories, series);
  const tooltip = (index: number) =>
    [
      categories[index],
      ...series.map((entry) => {
        const datum = entry.values[index];
        return `${entry.label}: ${datum ? format.value(datum.value) : '—'}`;
      }),
    ].join(' · ');

  return (
    <figure className={cn('ui-chart', className)}>
      {series.length > 1 && <ChartLegend series={series} />}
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
              <line className="ui-chart-grid" x1={layout.plot.left} x2={layout.plot.right} y1={tick.y} y2={tick.y} />
              <text
                className="ui-chart-tick"
                x={layout.plot.left - 6}
                y={tick.y}
                textAnchor="end"
                dominantBaseline="middle"
              >
                {format.tick(tick.value)}
              </text>
            </g>
          ))}
          {format.unit && (
            <text className="ui-chart-tick" x={layout.plot.left - 6} y={2} textAnchor="end" dominantBaseline="hanging">
              {format.unit}
            </text>
          )}
          {layout.xLabels.map((label, index) => (
            <text
              key={`${index}:${label.label}`}
              className="ui-chart-tick"
              x={label.x}
              y={layout.height - 6}
              textAnchor="middle"
            >
              {fitLabel(label.label, 10)}
            </text>
          ))}
          <line
            className="ui-chart-axis"
            x1={layout.plot.left}
            x2={layout.plot.right}
            y1={layout.plot.bottom}
            y2={layout.plot.bottom}
          />
          {layout.lines.map((line) => (
            <g key={line.id} className={`is-tone-${line.tone}`}>
              <path className="ui-chart-line" d={line.path} />
              {line.points
                .filter((point) => point.marked)
                .map((point) => (
                  <circle key={`${point.x}`} className="ui-chart-marker" cx={point.x} cy={point.y} r={4} />
                ))}
            </g>
          ))}
          {layout.columns.map((column) => (
            <g key={column.index} className="ui-chart-column">
              <line
                className="ui-chart-crosshair"
                x1={column.x}
                x2={column.x}
                y1={layout.plot.top}
                y2={layout.plot.bottom}
              />
              <rect
                className="ui-chart-hit"
                x={column.hit.x}
                y={layout.plot.top}
                width={column.hit.width}
                height={layout.plot.bottom - layout.plot.top}
                data-tooltip={tooltip(column.index)}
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
          categories={categories}
          series={series}
          format={format}
        />
      )}
    </figure>
  );
}
