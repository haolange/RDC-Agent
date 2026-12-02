import { BrowserWindow, dialog } from 'electron';
import { isBrowserQaFullAccessRun } from '../runtime/browserQaRun';
import { runtimeLogService } from '../runtime/RuntimeLogService';

export interface MainConfirmation {
  /** Stable action id for logs, e.g. `knowledge.write` or `trust.mcp`. */
  action: string;
  title: string;
  message: string;
  detail: string;
  confirmLabel: string;
  cancelLabel: string;
}

/**
 * Asks the person at the app in a native dialog that the renderer can neither draw nor answer. Without
 * a focused window nothing is confirmed, except an unpackaged Browser QA run with explicit full access, which is
 * logged (`isBrowserQaFullAccessRun`).
 */
export async function confirmInMainProcess(request: MainConfirmation): Promise<boolean> {
  const owner =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((win) => !win.isDestroyed()) ?? undefined;
  if (!owner) {
    if (!isBrowserQaFullAccessRun()) return false;
    runtimeLogService.log({
      scope: 'app',
      namespace: 'context',
      severity: 'warning',
      title: 'Browser QA confirmation auto-accepted',
      summary: `${request.action} was auto-confirmed because Browser QA full access is explicitly enabled.`,
      raw: { action: request.action, detail: request.detail },
    });
    return true;
  }
  const result = await dialog.showMessageBox(owner, {
    type: 'warning',
    buttons: [request.confirmLabel, request.cancelLabel],
    defaultId: 1,
    cancelId: 1,
    title: request.title,
    message: request.message,
    detail: request.detail,
    noLink: true,
  });
  return result.response === 0;
}
