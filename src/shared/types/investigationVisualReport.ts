import type { MeasuredPhase } from './investigationFigures';
import type { ImageRegion, PresentationSlot, ValueFormat } from './presentationBlocks';
import type { InvestigationMission } from './renderdocInvestigation';
import type { SampleStat } from '../utils/sampleStats';

/**
 * A visual report: one ready report version laid out as blocks. The record holds only bindings into the report's
 * closure; main resolves every number, row and image from the records and receipts, so the model chooses what to show
 * and how, never a value.
 */

/** An image the report's evidence or experiments cite, by the bytes they cite. */
export interface ImageBinding {
  uri: string;
  expectedHash: string;
}

/** A place in one tool result an Evidence record cites: the result's JSON text, then an RFC 6901 pointer into it. */
export interface EvidencePointer {
  evidenceId: string;
  /** One of the Evidence record's `artifactRefs` URIs; its hash comes from the record. */
  artifact: string;
  pointer: string;
}

/** One statistic of one measured phase of a closed experiment, narrowed to a draw (and counter) when given. */
export interface MeasurementValueSource {
  from: 'measurement';
  experimentId: string;
  phase: MeasuredPhase;
  stat: SampleStat;
  eventId?: number;
  /** Required for counter measurements: different counters do not add up. */
  counterId?: number;
}

export type EvidenceValueSource = { from: 'evidence' } & EvidencePointer;

export type ValueSource = MeasurementValueSource | EvidenceValueSource;

export const VALUE_OPS = ['delta', 'ratio', 'percentChange'] as const;
export type ValueOp = (typeof VALUE_OPS)[number];

/** A value, or one derivation of two values; derivations do not nest. */
export type ValueExpr = ValueSource | { op: ValueOp; a: ValueSource; b: ValueSource };

/** The rows of an object array in a tool result, and the columns to show from each; a row without a key shows it empty. */
export interface RowsBinding extends EvidencePointer {
  columns: Array<{ key: string; label: string; format?: ValueFormat }>;
}

export type ChartSource =
  /** The measured phases as series; `eventIds` picks the draws when there are more than a chart holds. */
  | { from: 'measurement'; experimentId: string; eventIds?: number[]; counterId?: number }
  /** `category` names the column that labels each row; every other column is a series (bar, line) or start then end. */
  | { from: 'rows'; rows: RowsBinding; category: string };

export type VisualBlock =
  | { type: 'text'; markdown: string }
  | { type: 'metric'; label: string; value: ValueExpr; compareTo?: ValueExpr; format?: ValueFormat; caption?: string }
  | { type: 'image'; image: ImageBinding; caption: string; region?: ImageRegion }
  | {
      type: 'imageCompare';
      title: string;
      before: ImageBinding;
      after: ImageBinding;
      diff?: ImageBinding;
      caption?: string;
    }
  | { type: 'chart'; kind: 'bar' | 'line' | 'timeline'; title: string; source: ChartSource; format?: ValueFormat }
  | { type: 'table'; title: string; source: RowsBinding }
  | { type: 'diagram'; title: string; mermaid: string }
  | { type: 'columns'; columns: [VisualBlock[], VisualBlock[]] };

export type VisualBlockType = VisualBlock['type'];

/** Blocks that may open the report and stand in the chat card. */
export const VISUAL_REPORT_LEAD_TYPES = [
  'metric',
  'imageCompare',
  'chart',
] as const satisfies readonly VisualBlockType[];

export const VISUAL_REPORT_LIMITS = {
  lead: 3,
  sections: 12,
  blocksPerSection: 12,
  blocks: 40,
  tableRows: 200,
  tableColumns: 8,
  chartCategories: 50,
  linePoints: 200,
  chartSeries: 6,
  markdown: 4000,
  mermaid: 4000,
  title: 200,
  caption: 400,
  pointer: 256,
} as const;

export interface VisualReportRecord {
  title: string;
  mission: InvestigationMission;
  /** The ready report version this view lays out; the write's sourceRefs must name it too. */
  report: { artifactId: string; expectedHash: string };
  lead: VisualBlock[];
  sections: Array<{ heading: string; blocks: VisualBlock[] }>;
}

/** A visual report as the reader draws it: each block resolved, or marked unreadable on its own. */
export interface VisualReportView {
  artifactId: string;
  contentHash: string;
  title: string;
  mission: InvestigationMission;
  report: { artifactId: string; expectedHash: string };
  /** Whether the bound report version is still the session's current one. */
  reportCurrent: boolean;
  lead: PresentationSlot[];
  sections: Array<{ heading: string; blocks: PresentationSlot[] }>;
}

/** What one binding resolved to, echoed to the model after a write so it can check what it pointed at. */
export interface VisualReportEchoLine {
  path: string;
  label: string;
  value: string;
  source: string;
}
