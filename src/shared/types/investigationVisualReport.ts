import type { ExperimentFigure } from './investigationFigures';
import type { ChartView, ImageRegion, PresentationImage, TableView } from './presentationBlocks';
import type { ClaimRecord, EvidenceRecord, ExperimentRecord, InvestigationMission } from './renderdocInvestigation';
import type { SurfaceView } from './surface';
import type { SurfaceSpec } from './surfaceSpec';

/**
 * A visual report: one ready report version laid out as a Canvas surface whose components bind into the report's
 * closure (see `surfaceSpec`); main resolves every value.
 */

export interface VisualReportRecord {
  title: string;
  mission: InvestigationMission;
  /** The ready report version this view lays out; the write's sourceRefs must name it too. */
  report: { artifactId: string; expectedHash: string };
  /** Up to three stat, imageCompare or chart components that stand in the chat card, in this order. */
  highlights?: string[];
  surface: SurfaceSpec;
}

/** A visual report as the reader draws it: the surface with each node resolved, or marked unreadable on its own. */
export interface VisualReportView {
  artifactId: string;
  contentHash: string;
  title: string;
  mission: InvestigationMission;
  report: { artifactId: string; expectedHash: string };
  /** Whether the bound report version is still the session's current one. */
  reportCurrent: boolean;
  highlights: string[];
  surface: SurfaceView<InvestigationBlockView>;
}

/** Whether a figure element rests on an observation, or on a reconstruction or inference. */
/** Which chat surface an answer shows: its owning session and the link the answer wrote. */
export interface ChatSurfaceReadRequest {
  sessionId: string;
  link: string;
}

/** A chat surface resolved against the session as it is now, or why its stored bytes do not read. */
export type ChatSurfaceReadResult =
  | { ok: true; surface: SurfaceView<InvestigationBlockView> }
  | { ok: false; status: 'hash-mismatch' | 'error'; errorCode: string; error: string };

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
    }
  | { type: 'pixelSamples'; title: string; columns: string[]; rows: Array<{ label: string; cells: PixelSample[] }> }
  | { type: 'evidenceChain'; title: string; items: EvidenceChainItem[] };

/** One colour reading: linear channel values, and whether it equals the first reading of its row. */
export interface PixelSample {
  rgba: [number, number, number, number | null];
  unchanged: boolean;
}

export type EvidenceChainItem =
  | { kind: 'claim'; claimId: string; statement: string; verification: ClaimRecord['verification'] }
  | { kind: 'evidence'; evidenceId: string; summary: string; epistemic: EvidenceRecord['epistemicStatus'] };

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
  'pixelSamples',
  'evidenceChain',
] as const satisfies readonly InvestigationBlockType[];
