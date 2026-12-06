import type { ExperimentFigure } from './investigationFigures';
import type {
  ChartView,
  ImageRegion,
  PresentationImage,
  PresentationSlot,
  TableView,
  ValueFormat,
} from './presentationBlocks';
import type { ClaimRecord, ExperimentRecord, InvestigationMission } from './renderdocInvestigation';
import type { ChartSource, ImageBinding, InvestigationBlock, RowsBinding, ValueExpr } from './surfaceSpec';

/**
 * A visual report: one ready report version laid out as blocks bound into the report's closure (see `surfaceSpec`).
 */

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
