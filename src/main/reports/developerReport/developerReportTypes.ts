import type { InvestigationFigures } from '@shared/types/investigationFigures';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
import type {
  ChallengeRecord,
  InvestigationArtifactManifest,
  InvestigationReport,
  MissionCheckpoint,
  ResolvedInvestigationReport,
  WorldState,
} from '@shared/types/renderdocInvestigation';
import type { AppLanguage } from '@shared/types/settings';

/** One Task as the timeline shows it: when it ran, how, and how it ended. */
export interface DeveloperReportTask {
  taskId: string;
  subject: string;
  status: string;
  createdAt: number;
  /** The first execution's start; null for a Task that never ran. */
  startedAt: number | null;
  /** When the last execution settled; null while one is still open or none ran. */
  settledAt: number | null;
  /** Execution modes in the order the executions started (direct, subagent, handoff). */
  modes: string[];
  /** The last settled execution's result. */
  result: { disposition: string; summary: string } | null;
}

/** A record or file the report draws on, as the Artifact Index lists it. */
export interface DeveloperReportIndexEntry {
  /** Record kind (`claim`, `evidence`, …) or file role (`plan`, `receipt`). */
  kind: string;
  /** The record's own id (claimId, evidenceId, …) or the file's URI. */
  id: string;
  /** The stored artifact that holds the record; absent for files and records held by no current artifact. */
  artifactId?: string;
  hash: string;
}

/**
 * Everything the developer report is composed from. Collection reads the session's stores once; composition is a pure
 * function of this value, so the same records always give the same document.
 */
export interface DeveloperReportInput {
  language: AppLanguage;
  /** ISO time the export ran; the only clock the document reads. */
  generatedAt: string;
  report: { manifest: InvestigationArtifactManifest; record: InvestigationReport; contentHash: string };
  resolved: ResolvedInvestigationReport;
  figures: InvestigationFigures;
  /** The latest ready visual report laid out on this exact report version, resolved as the reader draws it. */
  visualReport: VisualReportView | null;
  /** The world states the closure's records name, each once, in first-named order. */
  worldStates: WorldState[];
  /** Named world states that no longer resolve or verify. */
  missingWorldStates: number;
  /** Challenges against the closure's claims, evidence and experiments. */
  challenges: ChallengeRecord[];
  /** The mission's latest current checkpoint. */
  checkpoint: MissionCheckpoint | null;
  /**
   * The frozen plan the session's execution was approved on, with its reader-facing body; the body is null when the
   * file no longer verifies against the approved hash. Null when no plan was approved in this session.
   */
  plan: { body: string | null; uri: string; hash: string } | null;
  /** The session's Tasks; null when the Task store could not be read. */
  tasks: DeveloperReportTask[] | null;
  records: DeveloperReportIndexEntry[];
  /** Images whose bytes verified against their recorded hash, by bare hash, with the extension to store them under. */
  images: ReadonlyMap<string, { extension: string }>;
}

export interface DeveloperReportAsset {
  /** Path inside the zip, relative to `report.md`. */
  path: string;
  uri: string;
  expectedHash: string;
}

export interface DeveloperReportDocument {
  markdown: string;
  assets: DeveloperReportAsset[];
}
