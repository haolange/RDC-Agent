import { linearScale } from './chartScale';
import type { ChartSeries, ChartTone } from './chartTypes';

export interface LinePoint {
  x: number;
  y: number;
  /** Drawn as a marker: every point while few are shown, and always a point no segment reaches. */
  marked: boolean;
}

export interface LineMark {
  id: string;
  tone: ChartTone;
  /** One subpath per run of values; a missing value breaks the line instead of bridging it. */
  path: string;
  points: readonly LinePoint[];
}

export interface LineColumn {
  index: number;
  x: number;
  /** The slot around this category across the plot, for the crosshair's hover. */
  hit: { x: number; width: number };
}

export interface LineChartLayout {
  width: number;
  height: number;
  plot: { left: number; right: number; top: number; bottom: number };
  ticks: readonly { value: number; y: number }[];
  xLabels: readonly { label: string; x: number }[];
  lines: readonly LineMark[];
  columns: readonly LineColumn[];
}

const TOP = 12;
const PLOT_HEIGHT = 168;
const AXIS_HEIGHT = 22;
const LEFT = 48;
const RIGHT_PAD = 12;
const MARKER_LIMIT = 24;
/** The room one x label needs; labels thin out to every k-th category past that. */
const X_LABEL_SPACE = 64;

/** Geometry of a line chart: categories along x at even steps, values up a zero-based y axis. */
export function lineChartLayout(
  width: number,
  categories: readonly string[],
  series: readonly ChartSeries[],
): LineChartLayout {
  const plot = { left: LEFT, right: Math.max(LEFT + 48, width - RIGHT_PAD), top: TOP, bottom: TOP + PLOT_HEIGHT };
  const values = series.flatMap((entry) => entry.values.flatMap((datum) => (datum ? [datum.value] : [])));
  const scale = linearScale(values, [plot.bottom, plot.top]);
  const count = categories.length;
  const step = count > 1 ? (plot.right - plot.left) / (count - 1) : plot.right - plot.left;
  const xAt = (index: number) => (count > 1 ? plot.left + index * step : (plot.left + plot.right) / 2);
  const lines = series.map((entry) => {
    const segments: string[] = [];
    const points: LinePoint[] = [];
    entry.values.forEach((datum, index) => {
      if (!datum) return;
      const x = xAt(index);
      const y = scale.at(datum.value);
      const joined = Boolean(entry.values[index - 1]);
      segments.push(`${joined ? 'L' : 'M'}${x},${y}`);
      const isolated = !joined && !entry.values[index + 1];
      points.push({ x, y, marked: count <= MARKER_LIMIT || isolated });
    });
    return { id: entry.id, tone: entry.tone, path: segments.join(' '), points };
  });
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor((plot.right - plot.left) / X_LABEL_SPACE))));
  return {
    width,
    height: plot.bottom + AXIS_HEIGHT,
    plot,
    ticks: scale.ticks.map((value) => ({ value, y: scale.at(value) })),
    xLabels: categories.flatMap((label, index) => (index % every === 0 ? [{ label, x: xAt(index) }] : [])),
    lines,
    columns: categories.map((_, index) => {
      const left = Math.max(plot.left - step / 2, xAt(index) - step / 2);
      const right = Math.min(plot.right + step / 2, xAt(index) + step / 2);
      return { index, x: xAt(index), hit: { x: left, width: right - left } };
    }),
  };
}
