import type { MeasuredPhase } from './investigationFigures';
import type { ImageRegion, ValueFormat } from './presentationBlocks';
import type { SurfaceTone } from './surface';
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

/**
 * A place in one of the session's own tool results, by its `session://tool-outputs/` URI. Main pins the bytes' hash
 * when a chat surface is written, so a later read shows those bytes or nothing. A report binds tool results only
 * through the Evidence records it cites.
 */
export interface ToolOutputPointer {
  toolOutput: string;
  pointer: string;
  /** Pinned by main when the surface is written; a model may leave it out. */
  expectedHash?: string;
}

/** A place in a tool result: through an Evidence record that cites it, or straight into a chat surface's session. */
export type ResultPointer = EvidencePointer | ToolOutputPointer;

export type EvidenceValueSource = { from: 'evidence' } & EvidencePointer;

export type ToolOutputValueSource = { from: 'toolOutput' } & ToolOutputPointer;

export type ValueSource = MeasurementValueSource | EvidenceValueSource | ToolOutputValueSource;

export const VALUE_OPS = ['delta', 'ratio', 'percentChange'] as const;
export type ValueOp = (typeof VALUE_OPS)[number];

/** A value, or one derivation of two values; derivations do not nest. */
export type ValueExpr = ValueSource | { op: ValueOp; a: ValueSource; b: ValueSource };

/** The rows of an object array in a tool result, and the columns to show from each; a row without a key shows it empty. */
export type RowsBinding = ResultPointer & {
  columns: Array<{ key: string; label: string; format?: ValueFormat }>;
};

export type ChartSource =
  /** The measured phases as series; `eventIds` picks the draws when there are more than a chart holds. */
  | { from: 'measurement'; experimentId: string; eventIds?: number[]; counterId?: number }
  /** `category` names the column that labels each row; every other column is a series (bar, line) or start then end. */
  | { from: 'rows'; rows: RowsBinding; category: string };

/** The JSON string at a pointer in a tool result, such as shader source. */
export type TextBinding = ResultPointer;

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
    }
  /** Colour readings side by side: each cell points at an [r, g, b] or [r, g, b, a] array of linear values. */
  | { type: 'pixelSamples'; title: string; columns: string[]; rows: Array<{ label: string; cells: ResultPointer[] }> }
  /** The claims and evidence a conclusion rests on, in reading order, each as recorded. */
  | { type: 'evidenceChain'; title: string; items: RecordCite[] };

/** Nodes that lay out other nodes by id. */
export type LayoutComponent =
  | { type: 'stack'; children: string[] }
  | { type: 'row'; children: string[] }
  | { type: 'grid'; columns: 2 | 3 | 4; children: string[] }
  | { type: 'card'; title?: string; children: string[] }
  | { type: 'tabs'; style?: 'tabs' | 'segmented'; tabs: Array<{ label: string; child: string }> }
  | { type: 'collapsible'; title: string; open?: boolean; children: string[] };

/** What a person can do from a surface; the closed set the renderer knows. */
export type SurfaceAction =
  | { type: 'ask'; prompt: string }
  | { type: 'exportDeveloperReport' }
  /** Opens the session's usage report; only a chat interface has one to open. */
  | { type: 'openUsageReport' };

/** A number a text names by `{name}`; the format must agree with the value's unit. */
export interface TextValue {
  value: ValueExpr;
  format?: ValueFormat;
}

export type ContentComponent =
  | (import('../utils/simulation').Simulation & { inputs?: Record<string, ValueExpr> })
  | { type: 'heading'; text: string }
  | { type: 'text'; markdown: string; values?: Record<string, TextValue> }
  /** `claimId` adds that claim's verification level as the callout's badge. */
  | { type: 'callout'; tone: SurfaceTone; title: string; body?: string; claimId?: string }
  | { type: 'badges'; items: Array<{ label: string; tone?: SurfaceTone }> }
  | { type: 'stat'; label: string; value: ValueExpr; compareTo?: ValueExpr; format?: ValueFormat; caption?: string }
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
  /** Rows × columns of values; with `baseline`, a cell equal to that column's cell in its row reads unchanged. */
  | {
      type: 'valueTable';
      title: string;
      columns: string[];
      rows: Array<{ label: string; cells: ValueExpr[] }>;
      format?: ValueFormat;
      baseline?: number;
    }
  | { type: 'diagram'; title: string; mermaid: string }
  | { type: 'actions'; items: Array<{ label: string; action: SurfaceAction }> };

/** One component of a surface spec: an id the tree refers to it by, and what it is. */
export type SurfaceComponent = { id: string } & (LayoutComponent | ContentComponent | InvestigationBlock);

export type SurfaceComponentType = SurfaceComponent['type'];

/** A surface as a model or the host writes it: a flat list of components and the id of the root. */
export interface SurfaceSpec {
  root: string;
  components: SurfaceComponent[];
}

export const SURFACE_LIMITS = {
  components: { chat: 48, canvas: 60 },
  depth: { chat: 6, canvas: 6 },
  children: 12,
  tabs: 6,
  badges: 8,
  actions: 4,
  textValues: 12,
  valueRows: 24,
  valueColumns: 6,
  chainItems: 12,
  highlights: 3,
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
