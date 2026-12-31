import { ipcMain } from 'electron';
import { AppError } from '@shared/errors/appError';
import { nativeMessage } from '../window/nativeI18n';
import { confirmInMainProcess } from '../window/mainConfirmation';
import { MemoryStore } from '../agent-runtime/memory';
import { appPathService } from '../runtime/AppPathService';
import { ipcApprovalTokenService } from '../runtime/IpcApprovalTokenService';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import {
  MemoryDeleteArgsSchema,
  MemoryGetArgsSchema,
  MemoryIssueApprovalTokenArgsSchema,
  MemoryListArgsSchema,
  MemoryWriteArgsSchema,
} from './validation/ipcSchemas';
import type { MemoryWriteRequest } from '@shared/types/electron';
import type { WorkbenchIpcContext } from './workbenchContext';
import type { IpcChannelTable } from './invokeRegistry';

const storeFor = (scope: 'user' | 'project', projectRoot?: string): MemoryStore => {
  if (scope === 'project') {
    if (!projectRoot) throw new Error('Project scope memory requires a project root.');
    return new MemoryStore(appPathService.getProjectResourcePaths(projectRoot).memoryPath);
  }
  return new MemoryStore(appPathService.getUserResourcePaths().memoryPath);
};

async function confirmMemoryMutation(
  action: 'memory.write' | 'memory.delete',
  scope: 'user' | 'project',
  name?: string,
): Promise<boolean> {
  return confirmInMainProcess({
    action,
    title: nativeMessage('memoryTitle'),
    message: nativeMessage(action === 'memory.write' ? 'memoryWrite' : 'memoryDelete'),
    detail: `${nativeMessage(scope === 'user' ? 'userScope' : 'projectScope')}${name ? ` · ${name}` : ''}`,
    confirmLabel: nativeMessage('allowOnce'),
    cancelLabel: nativeMessage('cancel'),
  });
}

export function registerMemoryHandlers(_context: WorkbenchIpcContext): void {
  const channels: IpcChannelTable = {
    ...memoryChannels(),
  };
  for (const [channel, handler] of Object.entries(channels)) ipcMain.handle(channel, handler);
}

/** Scoped memories: list and read, and confirmed writes and deletes with single-use approval tokens. */
function memoryChannels(): IpcChannelTable {
  return {
    'memory:issueApprovalToken': async (_event, ...rawArgs: unknown[]) => {
      const [request] = parseIpcArgs(MemoryIssueApprovalTokenArgsSchema, rawArgs, {
        label: 'memory:issueApprovalToken',
        maxBytes: 8 * 1024,
      });
      if (!(await confirmMemoryMutation(request.action, request.scope, request.name))) return { cancelled: true };
      return { token: ipcApprovalTokenService.issue(request) };
    },
    'memory:list': async (_event, ...rawArgs: unknown[]) => {
      const [scope, projectRoot] = parseIpcArgs(MemoryListArgsSchema, rawArgs, {
        label: 'memory:list',
        maxBytes: 8 * 1024,
        padTo: 2,
      });
      return {
        memories: (await storeFor(scope, projectRoot).listMemories()).map((memory) => ({
          ...memory,
          scope,
        })),
      };
    },
    'memory:get': async (_event, ...rawArgs: unknown[]) => {
      const [scope, name, projectRoot] = parseIpcArgs(MemoryGetArgsSchema, rawArgs, {
        label: 'memory:get',
        maxBytes: 8 * 1024,
        padTo: 3,
      });
      const memory = await storeFor(scope, projectRoot).getMemory(name);
      return { memory: memory ? { ...memory, scope } : null };
    },
    'memory:write': async (_event, ...rawArgs: unknown[]) => {
      const [request] = parseIpcArgs(MemoryWriteArgsSchema, rawArgs, {
        label: 'memory:write',
        maxBytes: 512 * 1024,
      }) as [MemoryWriteRequest];
      const consumed = ipcApprovalTokenService.consume({
        token: request.approvalToken,
        action: 'memory.write',
        scope: request.scope,
        name: request.name,
        projectRoot: request.projectRoot,
      });
      if (!consumed) throw new AppError('MEMORY_APPROVAL_TOKEN_INVALID', `memory.write ${request.name}`);
      const memory = await storeFor(request.scope, request.projectRoot).writeMemory({
        name: request.name,
        description: request.description,
        type: request.type,
        content: request.content,
        tags: request.tags,
      });
      return { name: memory.displayName };
    },
    'memory:delete': async (_event, ...rawArgs: unknown[]) => {
      const [scope, name, approvalToken, projectRoot] = parseIpcArgs(MemoryDeleteArgsSchema, rawArgs, {
        label: 'memory:delete',
        maxBytes: 8 * 1024,
        padTo: 4,
      });
      const consumed = ipcApprovalTokenService.consume({
        token: approvalToken,
        action: 'memory.delete',
        scope,
        name,
        projectRoot,
      });
      if (!consumed) throw new AppError('MEMORY_APPROVAL_TOKEN_INVALID', `memory.delete ${name}`);
      return { deleted: await storeFor(scope, projectRoot).deleteMemory(name) };
    },
  };
}
