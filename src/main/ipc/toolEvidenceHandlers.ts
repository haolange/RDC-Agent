import { ipcMain } from 'electron';
import { projectWorkspaceStore } from '../sessions/store/sessionStores';
import { gpuCliInvokerService } from '../gpu-tool/GpuCliInvokerService';
import { agentOrchestrator } from '../agent-runtime/orchestration/agentRuntimeRoot';
import { detectGpuInstallations, resolveGpuInstallation } from '../gpu-tool/GpuInstallationService';
import { settingsService } from '../settings/settings-core/SettingsService';
import { parseGpuNativeResult } from '../gpu-tool/GpuNativeProtocol';
import { parseIpcArgs } from './validation/IpcPayloadGuard';
import { EmptyArgsSchema } from './validation/commonIpcSchemas';
import { GpuInstallationArgsSchema } from './validation/gpuInstallationSchemas';
import type { WorkbenchIpcContext } from './workbenchContext';

export function registerToolEvidenceHandlers(context: WorkbenchIpcContext): void {
  const { state } = context;
  ipcMain.handle('tool:detectInstallations', (_event, ...rawArgs: unknown[]) => {
    parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'tool:detectInstallations', maxBytes: 1024 });
    return detectGpuInstallations(settingsService.snapshot().user.tooling.gpuCli);
  });
  ipcMain.handle('tool:resolveInstallation', (_event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(GpuInstallationArgsSchema, rawArgs, {
      label: 'tool:resolveInstallation',
      maxBytes: 65536,
    });
    return resolveGpuInstallation(request);
  });
  ipcMain.handle('tool:verifyInstallation', async (_event, ...rawArgs: unknown[]) => {
    const [request] = parseIpcArgs(GpuInstallationArgsSchema, rawArgs, {
      label: 'tool:verifyInstallation',
      maxBytes: 65536,
    });
    const settings = resolveGpuInstallation(request);
    const summary = await gpuCliInvokerService.getRuntimeSummary(true, settings);
    if (!summary.cli.available) throw new Error(summary.cli.unavailableReason);
    parseGpuNativeResult(
      await gpuCliInvokerService.executeCLI('doctor', ['--json'], { settings }),
      undefined,
      'gpu_tool.doctor',
    );
    return { settings, summary };
  });

  ipcMain.handle('mcp:getStatusSummary', async (_event, ...rawArgs: unknown[]) => {
    parseIpcArgs(EmptyArgsSchema, rawArgs, { label: 'mcp:getStatusSummary', maxBytes: 1024 });
    const projectId = state.currentProjectId ?? projectWorkspaceStore.getCurrentProjectId();
    const projectRoot = projectId ? (projectWorkspaceStore.getProjectById(projectId)?.rootPath ?? null) : null;
    return agentOrchestrator.getMcpServerStatusSummary(projectRoot);
  });
}
