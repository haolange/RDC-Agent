import { InvestigationError } from './investigationErrors';
import { assertNoOpaqueProviderPayload } from './investigationRecordSchemas';
import type {
  ArtifactSourceRef,
  InvestigationArtifactKind,
  InvestigationArtifactManifest,
  InvestigationMission,
  InvestigationRecord,
  InvestigationReport,
  WorldState,
} from '@shared/types/renderdocInvestigation';
import type { SessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import type { VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { SurfaceEchoLine } from '@shared/types/surfaceSpec';
import type { InvestigationLookup } from './investigationInvariants';
import type { InvestigationPersistBoundary, InvestigationTxnRole } from './investigationTxn';

export interface InvestigationWriteInput {
  kind: string;
  mission: InvestigationMission;
  title: string;
  summary: string;
  record: unknown;
  sourceRefs?: ArtifactSourceRef[];
  worldStateId?: string;
  supersedes?: string;
  status?: 'draft' | 'ready';
  artifactId?: string;
  createdAt?: string;
}

export interface InvestigationWriteResult {
  manifest: InvestigationArtifactManifest;
  contentUri: string;
  contentHash: string;
  record: InvestigationRecord;
  supersededArtifactId?: string;
  /** What a visual report's bindings resolved to, for the model to check what it pointed at. */
  echo?: SurfaceEchoLine[];
}

export interface InvestigationReadResult {
  manifest: InvestigationArtifactManifest;
  record: InvestigationRecord;
  contentUri: string;
  contentHash: string;
}

export interface InvestigationArtifactServiceDeps {
  receiptStore?: import('../gpu-tool/GpuExecutionReceipts').GpuExecutionReceipts;
  resolver?: SessionArtifactResolver;
  now?: () => Date;
  onPersistBoundary?: (
    boundary: InvestigationPersistBoundary,
    info: {
      txnId: string;
      uri?: string;
      role?: InvestigationTxnRole;
    },
  ) => void;
  lockMaxAttempts?: number;
}

export function requireCanonicalWriteMission(
  kind: InvestigationArtifactKind,
  inputMission: InvestigationMission,
  record: InvestigationRecord,
): InvestigationMission {
  if (kind !== 'report' && kind !== 'visual_report') return inputMission;
  const reportMission = (record as InvestigationReport | VisualReportRecord).mission;
  if (reportMission !== inputMission) {
    throw new InvestigationError(
      'INVESTIGATION_INVARIANT_VIOLATION',
      `input.mission ${inputMission} does not match ${kind}.mission ${reportMission}`,
      { details: { inputMission, reportMission } },
    );
  }
  return reportMission;
}

export function rejectOpaqueWriteInput(input: InvestigationWriteInput): void {
  try {
    assertNoOpaqueProviderPayload(input);
    assertNoOpaqueProviderPayload(input.record);
  } catch (error) {
    throw new InvestigationError(
      'INVESTIGATION_OPAQUE_PAYLOAD_DENIED',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function worldStateBindError(ready: boolean, message: string): InvestigationError {
  return new InvestigationError(ready ? 'INVESTIGATION_READY_DENIED' : 'INVESTIGATION_REF_UNRESOLVED', message);
}

export function worldStateResolvable(
  kind: InvestigationArtifactKind,
  record: InvestigationRecord,
  worldStateId: string,
  lookup: InvestigationLookup,
): boolean {
  if (kind === 'world_state' && (record as WorldState).worldStateId === worldStateId) return true;
  return lookup.getWorldState(worldStateId) != null;
}
