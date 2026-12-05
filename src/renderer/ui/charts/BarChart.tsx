import { useState } from 'react';
import { cn } from '../../lib/cn';
import { useUiLabels } from '../../lib/useUiLabels';
import { Button } from '../Button';
import { ChartDataTable } from './ChartDataTable';
import { ChartLegend } from './ChartLegend';
import { barChartLayout, fitLabel, type BarMark } from './barChartLayout';
import { useChartWidth } from './useChartWidth';
import type { ChartFormatters, ChartSeries } from './chartTypes';
import './charts.css';

export interface BarChartProps {
  /** Names what is plotted; the chart's accessible name and the data table's caption. */
  title: string;
  /** Heads the category column of the data table, e.g.「事件」. */
  categoryHeader: string;
  categories: readonly string[];
  series: readonly ChartSeries[];
  format: ChartFormatters;
  /** Draws only the first categories; the data table still lists every one. The owner sorts and says so. */
  plotLimit?: number;
  className?: string;
}

/**
 * Horizontal bars from one zero baseline, one bar per series in each category, with an optional min–max whisker.
 * Thin marks, hairline grid, a legend from two series up, value labels at the tips while few bars are shown, and the
 * same numbers in a data table behind "show data".
 */
export function BarChart({ title, categoryHeader, categories, series, format, plotLimit, className }: BarChartProps) {
  const labels = useUiLabels().chart;
  const [showData, setShowData] = useState(false);
  const { ref, width } = useChartWidth<HTMLDivElement>();
  const plotted = plotLimit === undefined ? categories : categories.slice(0, plotLimit);
  const layout = barChartLayout(width, plotted, series);
  const tooltip = (bar: BarMark) => {
    const { datum } = bar;
    const spread =
      datum.low !== undefined && datum.high !== undefined
        ? ` (${format.value(datum.low)} – ${format.value(datum.high)})`
        : '';
    return `${bar.categoryLabel} · ${bar.seriesLabel}: ${format.value(datum.value)}${spread}`;
  };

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
          {layout.categories.map((category, index) => (
            <text
              key={`${index}:${category.label}`}
              className="ui-chart-category"
              x={layout.plot.left - 8}
              y={category.centerY}
              textAnchor="end"
              dominantBaseline="middle"
            >
              {fitLabel(category.label, layout.labelChars)}
            </text>
          ))}
          {layout.bars.map((bar) => (
            <g key={bar.key}>
              <path className={cn('ui-chart-bar', `is-tone-${bar.tone}`)} d={bar.path} />
              {bar.whisker && (
                <line
                  className="ui-chart-whisker"
                  x1={bar.whisker.x1}
                  x2={bar.whisker.x2}
                  y1={bar.centerY}
                  y2={bar.centerY}
                />
              )}
              {layout.labelTips && (
                <text className="ui-chart-value" x={bar.tipX + 6} y={bar.centerY} dominantBaseline="middle">
                  {format.value(bar.datum.value)}
                </text>
              )}
              <rect
                className="ui-chart-hit"
                x={bar.hit.x}
                y={bar.hit.y}
                width={bar.hit.width}
                height={bar.hit.height}
                data-tooltip={tooltip(bar)}
                aria-hidden="true"
              />
            </g>
          ))}
          <line
            className="ui-chart-axis"
            x1={layout.baselineX}
            x2={layout.baselineX}
            y1={layout.plot.top}
            y2={layout.plot.bottom}
          />
        </svg>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="ui-chart-data-toggle"
        aria-expanded={showData}
        onClick={() => setShowData((open) => !open)}
      >
        {showData ? labels.hideData : labels.showData}
      </Button>
      {showData && (
        <ChartDataTable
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
