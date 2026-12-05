/**
 * Presentation blocks as a renderer draws them: every value already resolved by main, every image named by the bytes
 * it must have. Nothing here knows where a value came from; the investigation layer resolves its bindings into these.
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

export interface PresentationSlot<Extra = never> {
  /** The block's place in its record, e.g. `sections/1/blocks/2`; diagnostics name blocks by it. */
  path: string;
  view: PresentationBlockView<Extra> | Extra;
}

export type PresentationBlockView<Extra = never> =
  | { type: 'text'; markdown: string }
  | { type: 'metric'; label: string; value: ResolvedValue; compareTo?: ResolvedValue; caption?: string }
  | { type: 'image'; image: PresentationImage; caption: string; region?: ImageRegion }
  | {
      type: 'imageCompare';
      title: string;
      before: PresentationImage;
      after: PresentationImage;
      diff?: PresentationImage;
      caption?: string;
    }
  | { type: 'chart'; title: string; chart: ChartView }
  | { type: 'table'; title: string; table: TableView }
  | { type: 'diagram'; title: string; mermaid: string }
  | { type: 'columns'; columns: [Array<PresentationSlot<Extra>>, Array<PresentationSlot<Extra>>] }
  /** A block whose source no longer reads; the reason is technical and only reaches diagnostics. */
  | { type: 'unreadable'; reason: string };
