import { linearScale } from './chartScale';

export interface TimelineSpan {
  label: string;
  start: number;
  end: number;
}

export interface TimelineRow extends TimelineSpan {
  x: number;
  y: number;
  /** At least one pixel, so an instant still shows. */
  width: number;
  height: number;
  centerY: number;
  hitY: number;
  hitHeight: number;
}

export interface TimelineLayout {
  width: number;
  height: number;
  plot: { left: number; right: number; top: number; bottom: number };
  ticks: readonly { value: number; x: number }[];
  rows: readonly TimelineRow[];
  labelChars: number;
}

const TOP = 4;
const BAND = 24;
const SPAN_HEIGHT = 12;
const AXIS_HEIGHT = 22;
const RIGHT_PAD = 16;
const META_CHAR_WIDTH = 7;

/** Geometry of a timeline: one row per span, the axis spanning the earliest start to the latest end. */
export function timelineLayout(width: number, spans: readonly TimelineSpan[]): TimelineLayout {
  const labelWidth = Math.round(Math.min(168, Math.max(64, width * 0.28)));
  const plot = {
    left: labelWidth + 8,
    right: Math.max(labelWidth + 48, width - RIGHT_PAD),
    top: TOP,
    bottom: TOP + spans.length * BAND,
  };
  const scale = linearScale(
    spans.flatMap((span) => [span.start, span.end]),
    [plot.left, plot.right],
    5,
    'span',
  );
  return {
    width,
    height: plot.bottom + AXIS_HEIGHT,
    plot,
    ticks: scale.ticks.map((value) => ({ value, x: scale.at(value) })),
    rows: spans.map((span, index) => {
      const top = TOP + index * BAND;
      const x = scale.at(span.start);
      return {
        ...span,
        x,
        y: top + (BAND - SPAN_HEIGHT) / 2,
        width: Math.max(1, scale.at(span.end) - x),
        height: SPAN_HEIGHT,
        centerY: top + BAND / 2,
        hitY: top,
        hitHeight: BAND,
      };
    }),
    labelChars: Math.max(4, Math.floor(labelWidth / META_CHAR_WIDTH)),
  };
}
