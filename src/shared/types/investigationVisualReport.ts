import type { ExperimentFigure, MeasuredPhase } from './investigationFigures';
import type {
  ChartView,
  ImageRegion,
  PresentationImage,
  PresentationSlot,
  TableView,
  ValueFormat,
} from './presentationBlocks';
import type { ClaimRecord, ExperimentRecord, InvestigationMission } from './renderdocInvestigation';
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

export type VisualBlock =
  | InvestigationBlock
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
  graphNodes: 40,
  graphEdges: 80,
  lifetimeRows: 400,
  lifetimeLanes: 24,
  shaderText: 20000,
  alignmentCaptures: 4,
  alignmentRows: 12,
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
  lead: VisualReportSlot[];
  sections: Array<{ heading: string; blocks: VisualReportSlot[] }>;
}

/** Whether a figure element rests on an observation, or on a reconstruction or inference. */
export type FigureBasis = 'observed' | 'inferred';

export type ResourceAccess = 'read' | 'write' | 'readWrite' | 'bound';

/** An investigation block as the reader draws it, every value taken from the records main read. */
export type InvestigationBlockView =
  | { type: 'claim'; claim: ClaimRecord }
  | { type: 'experiment'; experiment: ExperimentRecord; figure: ExperimentFigure }
  | { type: 'pixelEvidence'; image: PresentationImage; region: ImageRegion; readings: TableView; caption?: string }
  | {
      type: 'passGraph';
      title: string;
      nodes: Array<{ id: string; label: string; group?: string; basis: FigureBasis }>;
      edges: Array<{ from: string; to: string; basis: FigureBasis }>;
    }
  | {
      type: 'resourceLifetime';
      title: string;
      lanes: Array<{ label: string; marks: Array<{ eventId: number; access: ResourceAccess }> }>;
      /** The tool result says it holds only part of the usage. */
      incomplete: boolean;
    }
  | { type: 'gpuTiming'; title: string; chart: ChartView }
  | { type: 'shaderDiff'; title: string; before: string; after: string; caption?: string }
  | {
      type: 'captureAlignment';
      title: string;
      captures: string[];
      rows: Array<{ axis: string; cells: Array<Pick<ClaimRecord, 'statement' | 'verification'> | null> }>;
    };

export type InvestigationBlockType = InvestigationBlockView['type'];

export const INVESTIGATION_BLOCK_TYPES = [
  'claim',
  'experiment',
  'pixelEvidence',
  'passGraph',
  'resourceLifetime',
  'gpuTiming',
  'shaderDiff',
  'captureAlignment',
] as const satisfies readonly InvestigationBlockType[];

/** One block of a visual report: a presentation block or an investigation block, resolved or unreadable. */
export type VisualReportSlot = PresentationSlot<InvestigationBlockView>;

/** What one binding resolved to, echoed to the model after a write so it can check what it pointed at. */
export interface VisualReportEchoLine {
  path: string;
  label: string;
  value: string;
  source: string;
}
