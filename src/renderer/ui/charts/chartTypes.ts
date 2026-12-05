/**
 * The hue a series wears. The three experiment phases keep one hue in every figure; other series take the numbered
 * hues in order, never cycled (a seventh series folds into "other" or a second chart).
 */
export type ChartTone =
  'baseline' | 'variant' | 'restored' | 'series-1' | 'series-2' | 'series-3' | 'series-4' | 'series-5' | 'series-6';

export interface ChartDatum {
  value: number;
  /** The spread the value summarises (the smallest and largest sample), drawn as a thin whisker. */
  low?: number;
  high?: number;
}

export interface ChartSeries {
  id: string;
  label: string;
  tone: ChartTone;
  /** One entry per category, in the categories' order; null where the series has no value. */
  values: readonly (ChartDatum | null)[];
}

export interface ChartFormatters {
  /** A value with its unit, for labels, tooltips and the data table. */
  value: (value: number) => string;
  /** A value without its unit, for axis ticks. */
  tick: (value: number) => string;
  /** The unit the ticks share (ms, µs); empty for plain counts. */
  unit: string;
}
