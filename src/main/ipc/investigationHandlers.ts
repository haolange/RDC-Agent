import { ipcMain } from 'electron';
import { AppError } from '@shared/errors/appError';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { InvestigationError, isInvestigationStoreDegraded } from '../investigation/investigationErrors';
import { investigationArtifactService } from '../investigation/InvestigationArtifactService';
import { sessionRecordStore } from '../sessions/store/sessionStores';
import { listInvestigationArtifacts } from '../agent-trace/rightRailInvestigationArtifacts';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import { InvestigationReadArgsSchema, InvestigationListArgsSchema } from './validation/investigationSchemas';
import type {
  InvestigationReadIpcResult,
  InvestigationReport,
  ResolvedInvestigationReport,
} from '@shared/types/renderdocInvestigation';
import type { WorkbenchIpcContext, WorkbenchIpcState } from './workbenchContext';

function sessionDenied(message: string): InvestigationReadIpcResult {
  return {
    ok: false,
    status: 'error',
    errorCode: 'INVESTIGATION_SESSION_DENIED',
    error: message,
  };
}

function assertActiveInvestigationOwner(
  state: WorkbenchIpcState,
  sessionId: string,
): InvestigationReadIpcResult | null {
  if (!state.currentSessionId || sessionId !== state.currentSessionId) {
    return sessionDenied('investigation:read requires the active session');
  }
  const session = sessionRecordStore.readSession(sessionId);
  if (!session) {
    return sessionDenied('investigation:read session was not found');
  }
  if (!state.currentProjectId || session.projectId !== state.currentProjectId) {
    return sessionDenied('investigation:read requires the active project owner');
  }
  return null;
}

function mapInvestigationReadError(error: unknown): InvestigationReadIpcResult {
  if (error instanceof SessionArtifactError && error.code === 'ARTIFACT_TOO_LARGE') {
    return {
      ok: false,
      status: 'error',
      errorCode: error.code,
      error: error.message,
    };
  }
  if (error instanceof InvestigationError) {
    if (error.code === 'INVESTIGATION_HASH_MISMATCH') {
      return { ok: false, status: 'hash-mismatch', errorCode: error.code, error: error.message };
    }
    if (isInvestigationStoreDegraded(error)) {
      return { ok: false, status: 'degraded', errorCode: error.code, error: error.message };
    }
    if (error.details?.artifactCode === 'ARTIFACT_TOO_LARGE') {
      return {
        ok: false,
        status: 'error',
        errorCode: 'ARTIFACT_TOO_LARGE',
        error: error.message,
      };
    }
    return { ok: false, status: 'error', errorCode: error.code, error: error.message };
  }
  return {
    ok: false,
    status: 'error',
    errorCode: 'INVESTIGATION_STORAGE_FAILED',
    error: error instanceof Error ? error.message : String(error),
  };
}

/** Failures of one related record; a store-wide failure (index, storage, degraded) still fails the read. */
const RECORD_UNREADABLE: ReadonlySet<string> = new Set([
  'INVESTIGATION_NOT_FOUND',
  'INVESTIGATION_SCHEMA_INVALID',
  'INVESTIGATION_REF_UNRESOLVED',
  'INVESTIGATION_HASH_MISMATCH',
  'INVESTIGATION_INVARIANT_VIOLATION',
]);

/** A related record the report names, or nothing when it is gone or no longer passes its own checks. */
function readableRecord<T>(read: () => T | null): T[] {
  try {
    const record = read();
    return record ? [record] : [];
  } catch (error) {
    if (error instanceof InvestigationError && RECORD_UNREADABLE.has(error.code)) return [];
    throw error;
  }
}

/**
 * The claims and experiments a report names, as the session holds them now. A record that no longer resolves, or no
 * longer passes its checks, is counted rather than dropped in silence and never makes the report itself unreadable;
 * the reader says the report is shown in part.
 */
function resolveReport(sessionId: string, report: InvestigationReport): ResolvedInvestigationReport {
  const lookup = investigationArtifactService.createLookup(sessionId);
  const claims = report.claimIds.flatMap((id) => readableRecord(() => lookup.getClaim(id)));
  const experiments = report.experimentIds.flatMap((id) => readableRecord(() => lookup.getExperiment(id)));
  return {
    claims,
    experiments,
    missing: {
      claims: report.claimIds.length - claims.length,
      experiments: report.experimentIds.length - experiments.length,
    },
  };
}

export function registerInvestigationHandlers(context: WorkbenchIpcContext): void {
  ipcMain.handle('investigation:list', (_event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(InvestigationListArgsSchema, rawArgs, {
      label: 'investigation:list',
      maxBytes: 4096,
    });
    const denied = assertActiveInvestigationOwner(context.state, request.sessionId);
    if (denied || request.projectId !== context.state.currentProjectId)
      throw new AppError('INVESTIGATION_SESSION_DENIED');
    return listInvestigationArtifacts(request.sessionId, request.cursor);
  });
  ipcMain.handle('investigation:read', async (_event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(InvestigationReadArgsSchema, rawArgs, {
      label: 'investigation:read',
      maxBytes: 4 * 1024,
    });
    const denied = assertActiveInvestigationOwner(context.state, request.sessionId);
    if (denied) return denied;
    try {
      const result = investigationArtifactService.readRecord(
        request.sessionId,
        request.artifactId,
        request.expectedHash,
      );
      return {
        ok: true,
        status: 'ready',
        manifest: result.manifest,
        record: result.record,
        contentHash: result.contentHash,
        ...(result.manifest.kind === 'report'
          ? { resolvedReport: resolveReport(request.sessionId, result.record as InvestigationReport) }
          : {}),
      } satisfies InvestigationReadIpcResult;
    } catch (error) {
      return mapInvestigationReadError(error);
    }
  });
}
