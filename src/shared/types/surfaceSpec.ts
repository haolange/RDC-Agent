import type { MeasuredPhase } from './investigationFigures';
import type { ImageRegion, ValueFormat } from './presentationBlocks';
import type { SampleStat } from '../utils/sampleStats';

/**
 * The binding language of a surface: how a spec names a number, a row set, an image or a text it shows. A spec holds
 * only bindings into a closure of records and receipts; main resolves every value, so the model chooses what to show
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

/** The JSON string at a pointer in a tool result an Evidence record cites, such as shader source. */
export type TextBinding = EvidencePointer;

/** A Claim or an Evidence record of the report's closure that one element of a figure rests on. */
export type RecordCite = { claimId: string } | { evidenceId: string };

export type GpuTimingSource =
  /** A closed experiment's timing: frame times as three phase lines, or per-draw durations as grouped bars. */
  | { from: 'experiment'; experimentId: string; eventIds?: number[] }
  /** Event durations recorded in a tool result: `category` labels each event, `duration` holds its time. */
  | { from: 'rows'; rows: RowsBinding; category: string; duration: string };

/** Blocks drawn from the investigation's own records; each shows what the records hold and nothing the model wrote. */
export type InvestigationBlock =
  | { type: 'claim'; claimId: string }
  | { type: 'experiment'; experimentId: string }
  | { type: 'pixelEvidence'; image: ImageBinding; region: ImageRegion; readings: RowsBinding; caption?: string }
  | {
      type: 'passGraph';
      title: string;
      nodes: Array<{ id: string; label: string; cites: RecordCite; group?: string }>;
      edges: Array<{ from: string; to: string; cites: RecordCite }>;
    }
  /** `event` holds the event id, `lane` the row label, `read` / `write` the access flags of each usage row. */
  | {
      type: 'resourceLifetime';
      title: string;
      source: RowsBinding;
      event: string;
      lane: string;
      read?: string;
      write?: string;
    }
  | { type: 'gpuTiming'; title: string; source: GpuTimingSource; format?: ValueFormat }
  | { type: 'shaderDiff'; title: string; before: TextBinding; after: TextBinding; caption?: string }
  | {
      type: 'captureAlignment';
      title: string;
      captures: Array<{ label: string; worldStateId: string }>;
      /** One cell per capture, in their order; an empty cell has no claim for that capture. */
      rows: Array<{ axis: string; cells: Array<{ claimId: string } | null> }>;
    };

export const SURFACE_LIMITS = {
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
  graphNodes: 40,
  graphEdges: 80,
  lifetimeRows: 400,
  lifetimeLanes: 24,
  shaderText: 20000,
  alignmentCaptures: 4,
  alignmentRows: 12,
} as const;

/** What one binding resolved to, echoed to the model after a write so it can check what it pointed at. */
export interface SurfaceEchoLine {
  path: string;
  label: string;
  value: string;
  source: string;
}
