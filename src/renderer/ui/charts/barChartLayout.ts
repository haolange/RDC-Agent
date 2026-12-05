import { horizontalBarPath, linearScale } from './chartScale';
import type { ChartDatum, ChartSeries, ChartTone } from './chartTypes';

export interface BarMark {
  key: string;
  categoryLabel: string;
  seriesLabel: string;
  tone: ChartTone;
  datum: ChartDatum;
  path: string;
  /** The tip, where the value label starts. */
  tipX: number;
  centerY: number;
  whisker: { x1: number; x2: number } | null;
  /** The whole slot of this bar across the plot, larger than the mark, for hover. */
  hit: { x: number; y: number; width: number; height: number };
}

export interface BarChartLayout {
  width: number;
  height: number;
  plot: { left: number; right: number; top: number; bottom: number };
  baselineX: number;
  ticks: readonly { value: number; x: number }[];
  categories: readonly { label: string; y: number; centerY: number }[];
  bars: readonly BarMark[];
  /** Value labels ride the bar tips only while few bars are shown; past that the table and tooltips carry them. */
  labelTips: boolean;
  labelChars: number;
}

const TOP = 4;
const AXIS_HEIGHT = 22;
const GROUP_GAP = 12;
const SURFACE_GAP = 2;
const TIP_SPACE = 72;
const LABEL_TIP_LIMIT = 6;
const META_CHAR_WIDTH = 7;

/** A bar is at most 24px thick; grouped bars are thinner so a group stays one readable unit. */
const barThickness = (seriesCount: number) => (seriesCount === 1 ? 20 : seriesCount === 2 ? 14 : 10);

const collectValues = (series: readonly ChartSeries[], count: number) =>
  series.flatMap((entry) =>
    entry.values
      .slice(0, count)
      .flatMap((datum) => (datum ? [datum.value, datum.low ?? datum.value, datum.high ?? datum.value] : [])),
  );

/** Geometry of a horizontal bar chart: categories down the side, one bar per series in each category's group. */
export function barChartLayout(
  width: number,
  categories: readonly string[],
  series: readonly ChartSeries[],
): BarChartLayout {
  const thickness = barThickness(series.length);
  const groupHeight = series.length * thickness + (series.length - 1) * SURFACE_GAP;
  const band = groupHeight + GROUP_GAP;
  const labelWidth = Math.round(Math.min(168, Math.max(64, width * 0.28)));
  const plot = {
    left: labelWidth + 8,
    right: Math.max(labelWidth + 48, width - TIP_SPACE),
    top: TOP,
    bottom: TOP + categories.length * band,
  };
  const scale = linearScale(collectValues(series, categories.length), [plot.left, plot.right]);
  const baselineX = scale.at(0);
  const bars: BarMark[] = [];
  series.forEach((entry, seriesIndex) => {
    entry.values.forEach((datum, categoryIndex) => {
      const categoryLabel = categories[categoryIndex];
      if (!datum || categoryLabel === undefined) return;
      const top = TOP + categoryIndex * band + GROUP_GAP / 2 + seriesIndex * (thickness + SURFACE_GAP);
      const tipX = scale.at(datum.value);
      const hasSpread = datum.low !== undefined && datum.high !== undefined;
      bars.push({
        key: `${entry.id}:${categoryIndex}`,
        categoryLabel,
        seriesLabel: entry.label,
        tone: entry.tone,
        datum,
        path: horizontalBarPath(baselineX, tipX, top, thickness),
        tipX: Math.max(tipX, hasSpread ? scale.at(datum.high ?? datum.value) : tipX),
        centerY: top + thickness / 2,
        whisker: hasSpread ? { x1: scale.at(datum.low ?? datum.value), x2: scale.at(datum.high ?? datum.value) } : null,
        hit: { x: plot.left, y: top - SURFACE_GAP / 2, width: plot.right - plot.left, height: thickness + SURFACE_GAP },
      });
    });
  });
  return {
    width,
    height: plot.bottom + AXIS_HEIGHT,
    plot,
    baselineX,
    ticks: scale.ticks.map((value) => ({ value, x: scale.at(value) })),
    categories: categories.map((label, index) => ({
      label,
      y: TOP + index * band,
      centerY: TOP + index * band + band / 2,
    })),
    bars,
    labelTips: bars.length <= LABEL_TIP_LIMIT,
    labelChars: Math.max(4, Math.floor(labelWidth / META_CHAR_WIDTH)),
  };
}

/** A category label cut to the room beside the plot; the full text stays in the tooltip and the table. */
export function fitLabel(label: string, chars: number): string {
  return label.length <= chars ? label : `${label.slice(0, Math.max(1, chars - 1))}…`;
}
