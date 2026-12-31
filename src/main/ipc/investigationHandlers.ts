import { dialog, ipcMain } from 'electron';
import { AppError } from '@shared/errors/appError';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { sessionArtifactResolver } from '../sessions/artifacts/SessionArtifactResolver';
import { InvestigationError, isInvestigationStoreDegraded } from '../investigation/investigationErrors';
import { investigationArtifactService } from '../investigation/InvestigationArtifactService';
import { readInvestigationForRenderer } from '../investigation/rendererRead';
import { readChatSurface } from '../investigation/surface/chatSurface';
import { gpuExecutionReceipts } from '../gpu-tool/GpuExecutionReceipts';
import { executionOfferStore, sessionRecordStore } from '../sessions/store/sessionStores';
import { planArtifactWriter } from '../sessions/run/sessionPlanArtifact';
import { buildDeveloperReport } from '../reports/developerReport/buildDeveloperReport';
import { writeFileAtomic } from '../runtime/atomicFile';
import { settingsService } from '../settings/settings-core/SettingsService';
import { TaskRegistry, createSessionTaskStore } from '../agent-runtime/tasks';
import { listInvestigationArtifacts } from '../agent-trace/rightRailInvestigationArtifacts';
import { nativeMessage } from '../window/nativeI18n';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import {
  ChatSurfaceArgsSchema,
  InvestigationRecordArgsSchema,
  InvestigationListArgsSchema,
} from './validation/investigationSchemas';
import type { DeveloperReportSources } from '../reports/developerReport/collectDeveloperReportInput';
import type { InvestigationReadIpcResult } from '@shared/types/renderdocInvestigation';
import type { ChatSurfaceReadResult, VisualReportRecord } from '@shared/types/investigationVisualReport';
import type { WorkbenchIpcContext, WorkbenchIpcState } from './workbenchContext';

function sessionDenied(message: string): InvestigationReadIpcResult {
  return {
    ok: false,
    status: 'error',
    errorCode: 'INVESTIGATION_SESSION_DENIED',
    error: message,
  };
}

/** Why a renderer request may not read this session's investigation, or null when it is the active session. */
function activeOwnerDenial(state: WorkbenchIpcState, sessionId: string): string | null {
  if (!state.currentSessionId || sessionId !== state.currentSessionId)
    return 'investigation:read requires the active session';
  const session = sessionRecordStore.readSession(sessionId);
  if (!session) return 'investigation:read session was not found';
  if (!state.currentProjectId || session.projectId !== state.currentProjectId)
    return 'investigation:read requires the active project owner';
  return null;
}

function assertActiveInvestigationOwner(
  state: WorkbenchIpcState,
  sessionId: string,
): InvestigationReadIpcResult | null {
  const denial = activeOwnerDenial(state, sessionId);
  return denial ? sessionDenied(denial) : null;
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

/** A chat surface that did not read, with the code of the failure that stopped it. */
function surfaceFailure(error: unknown): ChatSurfaceReadResult {
  return {
    ok: false,
    status: 'error',
    errorCode: error instanceof AppError ? error.code : 'INVESTIGATION_STORAGE_FAILED',
    error: error instanceof Error ? error.message : String(error),
  };
}

export function registerInvestigationHandlers(context: WorkbenchIpcContext): void {
  ipcMain.handle('investigation:list', async (_event, ...rawArgs: unknown[]) => {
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
    const [request] = parseIpcArgs(InvestigationRecordArgsSchema, rawArgs, {
      label: 'investigation:read',
      maxBytes: 4 * 1024,
    });
    const denied = assertActiveInvestigationOwner(context.state, request.sessionId);
    if (denied) return denied;
    try {
      return await readInvestigationForRenderer(request.sessionId, request.artifactId, request.expectedHash);
    } catch (error) {
      return mapInvestigationReadError(error);
    }
  });
  ipcMain.handle('investigation:readSurface', async (_event, ...rawArgs: unknown[]): Promise<ChatSurfaceReadResult> => {
    const [request] = parseIpcArgs(ChatSurfaceArgsSchema, rawArgs, {
      label: 'investigation:readSurface',
      maxBytes: 1024,
    });
    const denial = activeOwnerDenial(context.state, request.sessionId);
    if (denial) return { ok: false, status: 'error', errorCode: 'INVESTIGATION_SESSION_DENIED', error: denial };
    try {
      return await readChatSurface(request.sessionId, request.link);
    } catch (error) {
      return surfaceFailure(error);
    }
  });
  ipcMain.handle('investigation:exportDeveloperReport', async (_event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(InvestigationRecordArgsSchema, rawArgs, {
      label: 'investigation:exportDeveloperReport',
      maxBytes: 4 * 1024,
    });
    if (assertActiveInvestigationOwner(context.state, request.sessionId))
      throw new AppError('INVESTIGATION_SESSION_DENIED');
    // The document is built before the dialog, so a report that no longer verifies fails before a path is asked for.
    const report = await buildDeveloperReport(
      {
        ...request,
        language: settingsService.snapshot().user.appearance.language,
        generatedAt: new Date().toISOString(),
      },
      developerReportSources(request.sessionId),
    );
    // Main owns the destination: the renderer asks to export, the person picks where in a native dialog.
    const picked = await dialog.showSaveDialog({
      title: nativeMessage('exportDeveloperReport'),
      defaultPath: `${exportFileStem(report.title, 'technical-report')}.zip`,
      filters: [{ name: nativeMessage('zipFilter'), extensions: ['zip'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (picked.canceled || !picked.filePath) return null;
    await writeFileAtomic(picked.filePath, report.zip);
    return { path: picked.filePath };
  });
  ipcMain.handle('investigation:exportVisualReportPdf', async (event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(InvestigationRecordArgsSchema, rawArgs, {
      label: 'investigation:exportVisualReportPdf',
      maxBytes: 4 * 1024,
    });
    if (assertActiveInvestigationOwner(context.state, request.sessionId))
      throw new AppError('INVESTIGATION_SESSION_DENIED');
    const snapshot = await investigationArtifactService.snapshot(request.sessionId);
    const { manifest, record } = snapshot.record(request.artifactId, request.expectedHash);
    if (manifest.kind !== 'visual_report')
      throw new AppError('INVESTIGATION_EXPORT_KIND_MISMATCH', `${request.artifactId} is a ${manifest.kind}`);
    // The renderer has laid the report out as its print surface and waits on this call; the page prints first, so
    // the save dialog opens over the finished layout.
    const pdf = await event.sender.printToPDF({ printBackground: true, preferCSSPageSize: true });
    const picked = await dialog.showSaveDialog({
      title: nativeMessage('exportVisualReport'),
      defaultPath: `${exportFileStem((record as VisualReportRecord).title, 'visual-report')}.pdf`,
      filters: [{ name: nativeMessage('pdfFilter'), extensions: ['pdf'] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (picked.canceled || !picked.filePath) return null;
    await writeFileAtomic(picked.filePath, pdf);
    return { path: picked.filePath };
  });
}

function developerReportSources(sessionId: string): DeveloperReportSources {
  return {
    investigation: investigationArtifactService,
    figures: { resolver: sessionArtifactResolver, receipts: gpuExecutionReceipts },
    approvedOffer: (id) => executionOfferStore.read(id),
    readPlan: (id, uri, hash) => planArtifactWriter.readMarkdown(id, uri, hash).markdown,
    readTasks: () => new TaskRegistry(createSessionTaskStore(sessionId)).readConsistentSnapshot(),
  };
}

/** A file name from the report title: characters no file system accepts become hyphens, length capped. */
function exportFileStem(title: string, fallback: string): string {
  const stem = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .trim()
    .slice(0, 80)
    .trim();
  return stem || fallback;
}
