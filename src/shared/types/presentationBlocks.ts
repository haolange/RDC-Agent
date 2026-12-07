/**
 * The resolved values a surface node carries: numbers with their format, images by the bytes they must have, chart
 * and table data. Nothing here knows where a value came from; the investigation layer resolves its bindings into these.
 */

/** How a resolved number reads; a time format also says which unit the number is in. */
export const VALUE_FORMATS = [
  'number',
  'percent',
  'milliseconds',
  'microseconds',
  'seconds',
  'count',
  'bytes',
  'tokens',
  'usd',
] as const;
export type ValueFormat = (typeof VALUE_FORMATS)[number];

export const TIME_FORMATS: ReadonlySet<ValueFormat> = new Set(['milliseconds', 'microseconds', 'seconds']);

export interface ResolvedValue {
  value: number;
  format: ValueFormat;
}

export interface PresentationImage {
  uri: string;
  expectedHash: string;
}

/** A rectangle in the image's own pixels. */
export interface ImageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The fixed roles of an A/B/A comparison; any other series takes the categorical order. */
export type SeriesRole = 'baseline' | 'variant' | 'restored';

export interface SeriesView {
  id: string;
  label: string;
  role?: SeriesRole;
  values: Array<number | null>;
}

export type ChartView =
  | { kind: 'bar' | 'line'; categories: string[]; series: SeriesView[]; format: ValueFormat }
  | { kind: 'timeline'; rows: Array<{ label: string; start: number; end: number }>; format: ValueFormat };

export type TableCell = string | number | boolean | null;

export interface TableView {
  columns: Array<{ key: string; label: string; format?: ValueFormat }>;
  rows: TableCell[][];
}
