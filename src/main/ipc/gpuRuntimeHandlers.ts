import path from 'node:path';
import { dialog, ipcMain, shell } from 'electron';
import { AppError } from '@shared/errors/appError';
import { confirmMcpTrust, confirmResourceTrust } from '../window/trustConfirmation';
import { nativeMessage } from '../window/nativeI18n';
import { hookEngine } from '../hooks/HookEngine';
import { samePath } from '../platform/paths';
import { appPathService } from '../runtime/AppPathService';
import { SCOPED_IMPORT_EXTENSIONS, scopedRuntimeService } from '../settings/agent-manifests/ScopedRuntimeService';
import { agentRuntimeConfigService } from '../settings/agent-manifests/AgentRuntimeConfigService';
import { projectWorkspaceStore } from '../sessions/store/sessionStores';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import {
  GpuRuntimeDeleteArgsSchema,
  GpuRuntimeOverviewArgsSchema,
  GpuRuntimeRevealArgsSchema,
  GpuRuntimeRevokeHookArgsSchema,
  GpuRuntimeRevokeMcpArgsSchema,
  GpuRuntimeTestHookArgsSchema,
  GpuRuntimeTrustHookArgsSchema,
  GpuRuntimeTrustMcpArgsSchema,
  ScopedResourceImportArgsSchema,
  ScopedResourceWriteArgsSchema,
} from './validation/gpuRuntimeSchemas';
import type {
  HookEvent,
  ScopedResourceImportRequest,
  ScopedResourceKind,
  ScopedResourceWriteRequest,
} from '@shared/types/gpuRuntime';
import type { IpcChannelTable } from './invokeRegistry';

/**
 * A project root the renderer names must be a registered project. Main then reads, scaffolds and trusts resources only
 * under folders the person opened as projects, never under an arbitrary path.
 */
function ownedProjectRoot(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const target = path.resolve(raw);
  const project = projectWorkspaceStore.listProjects().find((entry) => samePath(entry.rootPath, target));
  if (!project) throw new AppError('PROJECT_ROOT_UNKNOWN', 'the folder is not an open project.');
  return project.rootPath;
}

async function mutateHookTrust(
  projectRoot: string | undefined | null,
  hookId: string,
  mutate: (hookId: string, trustRoot?: string) => void,
  confirm?: (hook: ReturnType<typeof hookEngine.list>[number]) => Promise<boolean>,
) {
  const overviewRoot = ownedProjectRoot(projectRoot);
  hookEngine.load(appPathService.getUserResourcePaths().hooksPath, overviewRoot);
  const hook = hookEngine.list().find((entry) => entry.definition.id === hookId);
  if (confirm && hook && !(await confirm(hook))) return scopedRuntimeService.overview(overviewRoot);
  // Same rule as renderer resolveHookTrustProjectRoot: only project-scope mutations receive a root.
  const trustRoot = hook?.scope === 'project' ? overviewRoot : undefined;
  mutate(hookId, trustRoot);
  return scopedRuntimeService.overview(overviewRoot);
}

export function registerGpuRuntimeHandlers(): void {
  const channels: IpcChannelTable = {
    ...scopedResourceChannels(),
    ...resourceTrustChannels(),
  };
  for (const [channel, handler] of Object.entries(channels)) ipcMain.handle(channel, handler);
}

/** Scoped runtime resources: overview, validation, upsert, import, delete and reveal. */
function scopedResourceChannels(): IpcChannelTable {
  return {
    'gpu-runtime:overview': (_event, ...rawArgs: unknown[]) => {
      const [projectRoot] = parseIpcArgs(GpuRuntimeOverviewArgsSchema, rawArgs, {
        label: 'gpu-runtime:overview',
        maxBytes: 8 * 1024,
        padTo: 1,
      });
      return scopedRuntimeService.overview(ownedProjectRoot(projectRoot));
    },
    'gpu-runtime:validate': (_event, ...rawArgs: unknown[]) => {
      const [request] = parseIpcArgs(ScopedResourceWriteArgsSchema, rawArgs, {
        label: 'gpu-runtime:validate',
        maxBytes: 2 * 1024 * 1024,
      }) as [ScopedResourceWriteRequest];
      const diagnostics = scopedRuntimeService.validate({
        ...request,
        projectRoot: ownedProjectRoot(request.projectRoot),
      });
      return { valid: diagnostics.length === 0, diagnostics };
    },
    'gpu-runtime:upsert': (_event, ...rawArgs: unknown[]) => {
      const [request] = parseIpcArgs(ScopedResourceWriteArgsSchema, rawArgs, {
        label: 'gpu-runtime:upsert',
        maxBytes: 2 * 1024 * 1024,
      }) as [ScopedResourceWriteRequest];
      const projectRoot = ownedProjectRoot(request.projectRoot);
      scopedRuntimeService.upsert({ ...request, projectRoot });
      return scopedRuntimeService.overview(projectRoot);
    },
    // Main picks the source file, so the renderer cannot point an import at an arbitrary path.
    'gpu-runtime:import': async (_event, ...rawArgs: unknown[]) => {
      const [request] = parseIpcArgs(ScopedResourceImportArgsSchema, rawArgs, {
        label: 'gpu-runtime:import',
        maxBytes: 16 * 1024,
      }) as [ScopedResourceImportRequest];
      const projectRoot = ownedProjectRoot(request.projectRoot);
      const extensions = SCOPED_IMPORT_EXTENSIONS[request.kind];
      if (!extensions)
        throw new AppError('SCOPED_IMPORT_UNSUPPORTED', `${request.kind} resources are not imported from files.`);
      const picked = await dialog.showOpenDialog({
        title: nativeMessage('importResource'),
        filters: [{ name: request.kind, extensions: [...extensions] }],
        properties: ['openFile'],
      });
      const filePath = picked.canceled ? undefined : picked.filePaths[0];
      if (!filePath) return null;
      const document = scopedRuntimeService.importFromFile({ ...request, filePath, projectRoot });
      return { overview: scopedRuntimeService.overview(projectRoot), id: document.id };
    },
    'gpu-runtime:delete': (_event, ...rawArgs: unknown[]) => {
      const [kind, scope, id, projectRoot] = parseIpcArgs(GpuRuntimeDeleteArgsSchema, rawArgs, {
        label: 'gpu-runtime:delete',
        maxBytes: 8 * 1024,
        padTo: 4,
      });
      const ownedRoot = ownedProjectRoot(projectRoot);
      scopedRuntimeService.delete(kind as ScopedResourceKind, scope, id, ownedRoot);
      return scopedRuntimeService.overview(ownedRoot);
    },
    'gpu-runtime:reveal': async (_event, ...rawArgs: unknown[]) => {
      const [sourcePath] = parseIpcArgs(GpuRuntimeRevealArgsSchema, rawArgs, {
        label: 'gpu-runtime:reveal',
        maxBytes: 8 * 1024,
      });
      shell.showItemInFolder(sourcePath);
    },
  };
}

/** Hook and MCP trust decisions, confirmed in main, and hook test runs. */
function resourceTrustChannels(): IpcChannelTable {
  return {
    'gpu-runtime:trustHook': (_event, ...rawArgs: unknown[]) => {
      const [projectRoot, hookId] = parseIpcArgs(GpuRuntimeTrustHookArgsSchema, rawArgs, {
        label: 'gpu-runtime:trustHook',
        maxBytes: 8 * 1024,
        padTo: 2,
      });
      return mutateHookTrust(
        projectRoot,
        hookId,
        (id, trustRoot) => {
          hookEngine.trustHook(id, trustRoot);
        },
        (hook) =>
          confirmResourceTrust(
            'hook',
            hook.definition.id,
            `${hook.sourcePath}\n${[hook.definition.command, ...hook.definition.args].join(' ')}`,
          ),
      );
    },
    'gpu-runtime:revokeHook': (_event, ...rawArgs: unknown[]) => {
      const [projectRoot, hookId] = parseIpcArgs(GpuRuntimeRevokeHookArgsSchema, rawArgs, {
        label: 'gpu-runtime:revokeHook',
        maxBytes: 8 * 1024,
        padTo: 2,
      });
      return mutateHookTrust(projectRoot, hookId, (id, trustRoot) => {
        hookEngine.revokeHook(id, trustRoot);
      });
    },
    'gpu-runtime:trustMcp': async (_event, ...rawArgs: unknown[]) => {
      const [rawRoot, descriptorId] = parseIpcArgs(GpuRuntimeTrustMcpArgsSchema, rawArgs, {
        label: 'gpu-runtime:trustMcp',
        maxBytes: 8 * 1024,
      });
      const projectRoot = ownedProjectRoot(rawRoot)!;
      const server = agentRuntimeConfigService
        .listMcpServers(projectRoot)
        .find((entry) => entry.id === descriptorId && entry.scope === 'project');
      if (!server) throw new AppError('MCP_DESCRIPTOR_UNKNOWN', `${descriptorId} is not a project MCP server here.`);
      if (!(await confirmMcpTrust(server))) return scopedRuntimeService.overview(projectRoot);
      return scopedRuntimeService.trustProjectMcp(projectRoot, descriptorId);
    },
    'gpu-runtime:revokeMcp': (_event, ...rawArgs: unknown[]) => {
      const [rawRoot, descriptorId] = parseIpcArgs(GpuRuntimeRevokeMcpArgsSchema, rawArgs, {
        label: 'gpu-runtime:revokeMcp',
        maxBytes: 8 * 1024,
      });
      return scopedRuntimeService.revokeProjectMcp(ownedProjectRoot(rawRoot)!, descriptorId);
    },
    'gpu-runtime:testHook': (_event, ...rawArgs: unknown[]) => {
      const [hookEvent, rawRoot, hookId] = parseIpcArgs(GpuRuntimeTestHookArgsSchema, rawArgs, {
        label: 'gpu-runtime:testHook',
        maxBytes: 8 * 1024,
        padTo: 3,
      });
      const projectRoot = ownedProjectRoot(rawRoot);
      const overview = scopedRuntimeService.overview(projectRoot);
      const context = {
        event: hookEvent as HookEvent,
        projectRoot,
        payload: { test: true, hookId, overviewHash: overview.resources.length },
      };
      return hookId ? hookEngine.test(hookId, context) : hookEngine.trigger(hookEvent as HookEvent, context);
    },
  };
}
