import fs from 'fs';
import path from 'path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron';
import { AppError } from '@shared/errors/appError';
import { nativeMessage } from '../window/nativeI18n';

import { appPathService } from '../runtime/AppPathService';
import { agentOrchestrator } from '../agent-runtime/orchestration/agentRuntimeRoot';
import { forgetContextCompositions } from '../agent-runtime/context/contextCompositionReader';
import { requestSnapshotStore } from '../agent-runtime/prompt/RequestSnapshotStore';
import { clearCrashDumps, summarizeCrashFiles } from '../runtime/crashFiles';
import { previousInstanceNotice } from '../runtime/previousInstanceDiagnosis';
import { lifecycleLedger } from '../runtime/LifecycleLedger';
import { reportProcessFault } from '../runtime/processFaultHandlers';
import { mainThreadHealth } from '../runtime/mainThreadHealth';
import { storageCounters } from '../runtime/storageCounters';
import { samePath } from '../platform/paths';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import { EmptyArgsSchema } from './validation/commonIpcSchemas';
import {
  AppCopyRegionImageArgsSchema,
  AppCopyTextArgsSchema,
  AppGetAvatarDataUrlArgsSchema,
  AppOpenPathArgsSchema,
  AppReportRendererFaultArgsSchema,
} from './validation/shellSchemas';
import type { IpcChannelTable } from './invokeRegistry';
import type { PerformanceDiagnostics } from '@shared/types/performanceDiagnostics';

const AVATAR_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

/** The main thread's own measurements plus the memory of every app process, for 复制诊断信息. */
function collectPerformanceDiagnostics(): PerformanceDiagnostics {
  const memory = process.memoryUsage();
  return {
    capturedAt: Date.now(),
    uptimeMs: Math.round(process.uptime() * 1000),
    mainMemory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
    },
    processes: app.getAppMetrics().map((metric) => ({
      type: metric.type,
      workingSetKb: metric.memory.workingSetSize,
      peakWorkingSetKb: metric.memory.peakWorkingSetSize,
    })),
    eventLoop: mainThreadHealth.snapshot(),
    storage: storageCounters.snapshot(),
  };
}

function getAvatarMimeType(filePath: string): string | null {
  return AVATAR_MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? null;
}

function copyAvatarToWorkspace(sourcePath: string): string | null {
  const mimeType = getAvatarMimeType(sourcePath);
  if (!mimeType || !fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    return null;
  }

  const paths = appPathService.getRuntimePaths();
  const avatarDir = path.join(paths.profileStatePath, 'avatar');
  const extension = path.extname(sourcePath).toLowerCase();
  const avatarPath = path.join(avatarDir, `profile-avatar${extension}`);

  fs.mkdirSync(avatarDir, { recursive: true });
  if (!samePath(sourcePath, avatarPath)) {
    fs.copyFileSync(sourcePath, avatarPath);
  }

  return avatarPath;
}

function readAvatarDataUrl(avatarPath: string): string | null {
  const mimeType = getAvatarMimeType(avatarPath);
  if (!mimeType || !fs.existsSync(avatarPath) || !fs.statSync(avatarPath).isFile()) {
    return null;
  }

  const content = fs.readFileSync(avatarPath);
  return `data:${mimeType};base64,${content.toString('base64')}`;
}

function getSenderWindow(event: IpcMainInvokeEvent): BrowserWindow | null {
  const sender = event.sender as IpcMainInvokeEvent['sender'] | undefined;
  return sender ? BrowserWindow.fromWebContents(sender) : null;
}

export function registerShellHandlers(): void {
  const channels: IpcChannelTable = {
    ...dialogChannels(),
    ...windowChannels(),
    ...appChannels(),
  };
  for (const [channel, handler] of Object.entries(channels)) ipcMain.handle(channel, handler);
}

/** Native file and directory pickers. */
function dialogChannels(): IpcChannelTable {
  return {
    'dialog:selectRdcFiles': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'dialog:selectRdcFiles', maxBytes: 1024 });
      const result = await dialog.showOpenDialog({
        title: nativeMessage('selectCaptures'),
        filters: [{ name: nativeMessage('captureFilter'), extensions: ['rdc'] }],
        properties: ['openFile', 'multiSelections'],
      });
      return result.canceled ? null : result.filePaths;
    },
    'dialog:selectKnowledgeImport': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'dialog:selectKnowledgeImport', maxBytes: 1024 });
      const result = await dialog.showOpenDialog({
        title: nativeMessage('selectKnowledge'),
        filters: [
          { name: nativeMessage('knowledgeFilter'), extensions: ['zip'] },
          { name: nativeMessage('caseFilter'), extensions: ['yaml', 'yml'] },
        ],
        properties: ['openFile'],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    'dialog:selectFiles': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'dialog:selectFiles', maxBytes: 1024 });
      const result = await dialog.showOpenDialog({
        title: nativeMessage('selectFiles'),
        properties: ['openFile', 'multiSelections'],
      });
      return result.canceled ? null : result.filePaths;
    },
    'dialog:selectDirectory': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'dialog:selectDirectory', maxBytes: 1024 });
      const result = await dialog.showOpenDialog({
        title: nativeMessage('selectDirectory'),
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? null : result.filePaths[0];
    },
  };
}

/** Window chrome controls of the sending window. */
function windowChannels(): IpcChannelTable {
  return {
    'window:minimize': async (event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'window:minimize', maxBytes: 1024 });
      getSenderWindow(event)?.minimize();
    },
    'window:toggleMaximize': async (event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'window:toggleMaximize', maxBytes: 1024 });
      const window = getSenderWindow(event);
      if (!window) return false;

      if (window.isMaximized()) {
        window.unmaximize();
        return false;
      }

      window.maximize();
      return true;
    },
    'window:close': async (event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'window:close', maxBytes: 1024 });
      getSenderWindow(event)?.close();
    },
    'window:isMaximized': async (event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'window:isMaximized', maxBytes: 1024 });
      return getSenderWindow(event)?.isMaximized() ?? false;
    },
  };
}

/** App metadata, the avatar, opening paths and the clipboard. */
function appChannels(): IpcChannelTable {
  return {
    'app:getMeta': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:getMeta', maxBytes: 1024 });
      return {
        version: app.getVersion(),
        productName: app.getName(),
        systemTheme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
        previousInstance: previousInstanceNotice(),
      };
    },
    'app:selectAvatar': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:selectAvatar', maxBytes: 1024 });
      const result = await dialog.showOpenDialog({
        title: nativeMessage('selectAvatar'),
        filters: [{ name: nativeMessage('imageFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
        properties: ['openFile'],
      });
      const [selectedPath] = result.filePaths;
      if (result.canceled || !selectedPath) {
        return null;
      }

      try {
        return copyAvatarToWorkspace(selectedPath);
      } catch (error) {
        console.warn('[IPC] Failed to import avatar:', error);
        return null;
      }
    },
    'app:getAvatarDataUrl': async (_event, ...rawArgs: unknown[]) => {
      const [avatarPath] = parseIpcArgs(AppGetAvatarDataUrlArgsSchema, rawArgs, {
        label: 'app:getAvatarDataUrl',
        maxBytes: 8 * 1024,
      });
      if (!avatarPath) {
        return null;
      }

      try {
        return readAvatarDataUrl(avatarPath);
      } catch (error) {
        console.warn('[IPC] Failed to read avatar:', error);
        return null;
      }
    },
    'app:openPath': async (_event, ...rawArgs: unknown[]) => {
      const [targetPath] = parseIpcArgs(AppOpenPathArgsSchema, rawArgs, {
        label: 'app:openPath',
        maxBytes: 8 * 1024,
      });
      try {
        const stats = fs.existsSync(targetPath) ? fs.statSync(targetPath) : null;
        if (stats?.isDirectory()) {
          await shell.openPath(targetPath);
        } else {
          shell.showItemInFolder(targetPath);
        }
      } catch {
        shell.showItemInFolder(targetPath);
      }
    },
    'app:copyText': async (_event, ...rawArgs: unknown[]) => {
      const [text] = parseIpcArgs(AppCopyTextArgsSchema, rawArgs, {
        label: 'app:copyText',
        maxBytes: 2 * 1024 * 1024,
      });
      clipboard.writeText(text);
      return { success: true };
    },
    // One block as the person sees it: main captures the sender's own page, so no pixels pass through the renderer.
    'app:copyRegionImage': async (event, ...rawArgs: unknown[]) => {
      const [rect] = parseIpcArgs(AppCopyRegionImageArgsSchema, rawArgs, {
        label: 'app:copyRegionImage',
        maxBytes: 1024,
      });
      const image = await event.sender.capturePage(rect);
      if (image.isEmpty()) return { success: false };
      clipboard.writeImage(image);
      return { success: true };
    },
    'app:readClipboardText': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, {
        label: 'app:readClipboardText',
      });
      return { success: true, text: clipboard.readText() };
    },
    'app:getCrashFiles': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:getCrashFiles', maxBytes: 1024 });
      return summarizeCrashFiles();
    },
    'app:clearCrashFiles': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:clearCrashFiles', maxBytes: 1024 });
      return clearCrashDumps();
    },
    'app:getRequestSnapshotUsage': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:getRequestSnapshotUsage', maxBytes: 1024 });
      return { bytes: await requestSnapshotStore.occupiedBytes() };
    },
    // Only when no request can be in flight: a request stored while its scope is cleared would name missing parts.
    'app:clearRequestSnapshots': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:clearRequestSnapshots', maxBytes: 1024 });
      if (agentOrchestrator.hasRunningWork()) throw new AppError('REQUEST_SNAPSHOTS_BUSY');
      await requestSnapshotStore.clear();
      forgetContextCompositions();
      return { bytes: await requestSnapshotStore.occupiedBytes() };
    },
    'app:getPerformanceDiagnostics': async (_event, ...rawArgs: unknown[]) => {
      parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'app:getPerformanceDiagnostics', maxBytes: 1024 });
      return collectPerformanceDiagnostics();
    },
    // A render-time exception the renderer's root error boundary caught; the page it shows offers the reload.
    'app:reportRendererFault': async (_event, ...rawArgs: unknown[]) => {
      const [report] = parseIpcArgs(AppReportRendererFaultArgsSchema, rawArgs, {
        label: 'app:reportRendererFault',
        maxBytes: 40 * 1024,
      });
      const fault = new Error(report.message);
      fault.stack = [report.stack ?? report.message, report.componentStack].filter(Boolean).join('\nComponent stack:');
      lifecycleLedger.recordFault('renderer-exception', fault);
      reportProcessFault('Render error in the renderer', fault);
    },
  };
}
