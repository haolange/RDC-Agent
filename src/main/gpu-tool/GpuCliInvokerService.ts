import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { z, type ZodType } from 'zod';
import { generateEventId, nowMs } from '@shared/utils/id';
import { AppError } from '@shared/errors/appError';
import { settingsService } from '../settings/settings-core/SettingsService';
import { shellInvocationService, type ShellInvocationService } from '../tools/ShellInvocationService';
import { samePath } from '../platform/paths';
import { gpuHostCanReplay, gpuInstallationFiles } from '../platform/gpuLayout';
import { assertGpuCliBinding } from '../runtime/gpuCliBinding';
import { canonicalJson, deepFreeze, validateDefinitions, validateApplicationOperations } from './GpuOperationCatalog';
import { parseGpuNativeResult } from './GpuNativeProtocol';
import { assertGpuCatalogIdentity, packagedGpuCatalogIdentity, type GpuCatalogIdentity } from './gpuCatalogIdentity';
import { resolveGpuBatchInvocation } from './resolveGpuBatchInvocation';
import {
  GPU_CANCEL_TIMEOUT_MS,
  GPU_CONTROL_TIMEOUT_MS,
  watchGpuOperation,
  type GpuOperationFrame,
  type GpuOperationResult,
} from './GpuOperationWatcher';
import { GPU_INTERMEDIATE_ROOT_ENV, withGpuHostRuntimeEnv } from './withGpuHostRuntimeEnv';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type {
  ToolArtifact,
  ToolCallResult,
  ToolRuntimeMetadata,
  ToolRuntimeSummary,
  ToolTraceEntry,
} from '@shared/types/tool';
import type { GpuOperationDefinition } from './GpuOperationCatalog';

const GPU_CONTROL_COMMANDS = new Set(['daemon', 'context', 'version', 'tools', 'doctor']);

/** Artifacts GPU Tool reports beside its data; fields this app does not read pass through. */
const ToolArtifactsSchema: ZodType<ToolArtifact[] | undefined> = z
  .array(
    z
      .object({
        artifact_id: z.string(),
        type: z.string(),
        mime: z.string(),
        size_bytes: z.number(),
        sha256: z.string(),
        path: z.string(),
        url: z.string().optional(),
        storage_backend: z.string(),
        metadata: z.record(z.string(), z.unknown()),
      })
      .passthrough(),
  )
  .optional();

export class GpuCliInvokerService {
  private catalogs = new Map<string, Promise<ToolCatalog>>();
  private validatedCatalogs = new Map<string, ToolCatalog>();
  private versions = new Map<string, string>();
  private traceListeners = new Set<(trace: ToolTraceEntry) => void>();

  constructor(
    private readonly shell: ShellInvocationService = shellInvocationService,
    private readonly expectedCatalog: () => GpuCatalogIdentity = packagedGpuCatalogIdentity,
  ) {}

  private getSettings(): GpuCliInvokerSettings {
    return settingsService.snapshot().user.tooling.gpuCli;
  }

  private createRuntimeMetadata(settings = this.getSettings(), catalog?: Partial<ToolCatalog>): ToolRuntimeMetadata {
    const resolved = withGpuHostRuntimeEnv(settings);
    return {
      source: settings.enabled && settings.command.trim() ? 'configured' : 'unconfigured',
      command: settings.command.trim(),
      workingDirectory: settings.workingDirectory.trim(),
      intermediateRoot: resolved.env[GPU_INTERMEDIATE_ROOT_ENV] ?? '',
      version: this.versions.get(canonicalJson(settings)) ?? null,
      catalog: {
        path: '',
        exists: !!catalog?.fingerprint,
        generatedAt: catalog?.generated_at ?? null,
        toolCount: catalog?.tool_count ?? (Array.isArray(catalog?.tools) ? catalog.tools.length : null),
      },
    };
  }

  private getAvailabilityFailure(settings = this.getSettings()): string | undefined {
    if (!settings.enabled) {
      return 'GPU Tool CLI invoker is disabled. Configure it in Settings.';
    }
    if (!settings.command.trim()) {
      return 'GPU Tool CLI command is not configured.';
    }
    const command = settings.command.trim();
    let root: string;
    try {
      root = path.resolve(assertGpuCliBinding(settings));
    } catch (error) {
      return (error as Error).message;
    }
    if ((path.isAbsolute(command) || command.includes(path.sep) || command.includes('/')) && !fs.existsSync(command)) {
      return `GPU Tool CLI command not found: ${command}`;
    }
    const entry = path.resolve(settings.workingDirectory || root, settings.argsPrefix[0]);
    if (!fs.existsSync(entry)) return `GPU_BINDING_INVALID: CLI entry not found: ${entry}`;
    const installed = gpuInstallationFiles(fs.realpathSync(root));
    if (!samePath(fs.realpathSync(command), installed.python) || !samePath(fs.realpathSync(entry), installed.entry)) {
      return 'GPU_BINDING_INVALID: Python and CLI must resolve inside the same installation.';
    }
    return undefined;
  }

  isAvailable(): boolean {
    return this.getAvailabilityFailure() === undefined && this.validatedCatalogs.has(canonicalJson(this.getSettings()));
  }

  getRuntimeMetadata(): ToolRuntimeMetadata {
    const settings = this.getSettings();
    return this.createRuntimeMetadata(settings, this.validatedCatalogs.get(canonicalJson(settings)));
  }

  async loadCatalog(settings: GpuCliInvokerSettings = this.getSettings(), refresh = false): Promise<ToolCatalog> {
    const frozen = deepFreeze(structuredClone(settings));
    const key = canonicalJson(frozen);
    const unavailable = this.getAvailabilityFailure(frozen);
    if (unavailable) {
      this.catalogs.delete(key);
      this.validatedCatalogs.delete(key);
      this.versions.delete(key);
      throw new Error(unavailable);
    }
    if (refresh) {
      this.catalogs.delete(key);
      this.validatedCatalogs.delete(key);
      this.versions.delete(key);
    }
    const cached = this.catalogs.get(key);
    if (cached) return cached;
    const loading = (async () => {
      const version = parseGpuNativeResult(
        await this.executeCLI('version', ['--json'], { settings: frozen }),
        undefined,
        'gpu_tool.version',
      );
      if (
        version.schema_version !== '3.0.0' ||
        version.data.schema_version !== '3.0.0' ||
        typeof version.data.tool_version !== 'string' ||
        !version.data.tool_version.trim()
      ) {
        throw new AppError(
          'GPU_UPGRADE_REQUIRED',
          'the configured CLI must provide the current canonical JSON contract.',
        );
      }
      const envelope = parseGpuNativeResult(
        await this.executeCLI('tools', ['list', '--full', '--json'], { settings: frozen }),
        undefined,
        'gpu_tool.tools.list',
      );
      if (envelope.schema_version !== '3.0.0' || envelope.data.schema_version !== '1')
        throw new AppError('GPU_UPGRADE_REQUIRED', 'unsupported catalog envelope schema.');
      const tools = validateDefinitions(envelope.data.tools, envelope.data.tool_count, envelope.data.fingerprint);
      validateApplicationOperations(tools);
      assertGpuCatalogIdentity(
        {
          toolVersion: version.data.tool_version,
          versionCatalog: version.data.catalog,
          served: { fingerprint: String(envelope.data.fingerprint), toolCount: tools.length },
        },
        this.expectedCatalog(),
      );
      const namespaces: ToolCatalog['namespaces'] = {};
      for (const tool of tools) namespaces[tool.namespace] ??= { description: '', groups: [] };
      this.versions.set(key, version.data.tool_version);
      const catalog: ToolCatalog = deepFreeze({
        schema_version: '1',
        fingerprint: String(envelope.data.fingerprint),
        tools,
        tool_count: tools.length,
        namespaces,
        runtime: this.createRuntimeMetadata(frozen, {
          tool_count: tools.length,
          schema_version: '1',
          fingerprint: String(envelope.data.fingerprint),
        }),
      });
      this.validatedCatalogs.set(key, catalog);
      return catalog;
    })();
    this.catalogs.set(key, loading);
    try {
      return await loading;
    } catch (error) {
      this.catalogs.delete(key);
      this.validatedCatalogs.delete(key);
      this.versions.delete(key);
      throw error;
    }
  }

  async getRuntimeSummary(
    refresh = false,
    draft: GpuCliInvokerSettings = this.getSettings(),
  ): Promise<ToolRuntimeSummary> {
    const settings = structuredClone(draft);
    if (refresh) {
      const key = canonicalJson(settings);
      this.catalogs.delete(key);
      this.validatedCatalogs.delete(key);
      this.versions.delete(key);
    }
    try {
      const catalog = await this.loadCatalog(settings);
      const counts = new Map<string, number>();
      for (const tool of catalog.tools) counts.set(tool.namespace, (counts.get(tool.namespace) ?? 0) + 1);
      return {
        runtime: this.createRuntimeMetadata(settings, catalog),
        cli: { available: true },
        captureReplay: gpuHostCanReplay(),
        namespaces: [...counts].map(([namespace, toolCount]) => ({
          namespace: `${namespace}.*`,
          toolCount,
          available: true,
        })),
      };
    } catch (error) {
      return {
        runtime: this.createRuntimeMetadata(settings),
        cli: { available: false, unavailableReason: error instanceof Error ? error.message : String(error) },
        captureReplay: gpuHostCanReplay(),
        namespaces: [],
      };
    }
  }

  private buildCommandArgs(
    settings: GpuCliInvokerSettings,
    command: string,
    args: string[],
    options: { contextId?: string } = {},
  ): string[] {
    const globalArgs: string[] = [];
    const commandArgs: string[] = [];
    let hasOwnerPid = false;

    for (let index = 0; index < args.length; index += 1) {
      const current = args[index];
      if (current === '--daemon-context' || current === '--owner-pid') {
        const value = args[index + 1];
        if (value) {
          globalArgs.push(current, value);
          if (current === '--owner-pid') hasOwnerPid = true;
          index += 1;
          continue;
        }
      }
      commandArgs.push(current);
    }

    if (options.contextId && !hasOwnerPid) {
      globalArgs.push('--owner-pid', String(process.pid));
    }

    const root = path.resolve(assertGpuCliBinding(settings));
    return [
      path.resolve(settings.workingDirectory || root, settings.argsPrefix[0]),
      '--json',
      ...globalArgs,
      command,
      ...commandArgs,
    ];
  }

  /**
   * The single choke point for GPU Tool processes. `call` runs an operation under the operation watcher: it carries the
   * frozen no-progress budget, a request id and the progress stream, has no process wall, and turns an abort into
   * `daemon cancel`. Control commands keep GPU_CONTROL_TIMEOUT_MS; the CLI's read-only shortcut queries cannot stream
   * frames, so the frozen patience is their wall.
   */
  async executeCLI(
    command: string,
    args: string[] = [],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      runId?: string;
      contextId?: string;
      abortSignal?: AbortSignal;
      settings?: GpuCliInvokerSettings;
      /** Frames of a `call` (heartbeats, progress, native calls) as they arrive. */
      onProgress?: (frame: GpuOperationFrame) => void;
    } = {},
  ): Promise<GpuOperationResult> {
    const startTime = nowMs();
    const incoming = options.settings ?? this.getSettings();
    const settings = withGpuHostRuntimeEnv({
      ...incoming,
      env: { ...incoming.env, ...options.env },
    });
    const unavailableReason = this.getAvailabilityFailure(settings);
    if (unavailableReason) {
      const key = canonicalJson(incoming);
      this.catalogs.delete(key);
      this.validatedCatalogs.delete(key);
      this.versions.delete(key);
      return {
        exitCode: 2,
        stdout: '',
        stderr: unavailableReason,
        duration_ms: nowMs() - startTime,
      };
    }

    if (command !== 'version' && !(command === 'tools' && args[0] === 'list')) {
      try {
        await this.loadCatalog(incoming);
      } catch (error) {
        return { exitCode: 2, stdout: '', stderr: (error as Error).message, duration_ms: nowMs() - startTime };
      }
    }

    const spawn = (cliCommand: string, cliArgs: string[]) => {
      const invocation = resolveGpuBatchInvocation(
        settings.command,
        this.buildCommandArgs(settings, cliCommand, cliArgs, { contextId: options.contextId }),
      );
      return {
        command: invocation.command,
        args: invocation.args,
        cwd: options.cwd || settings.workingDirectory || undefined,
        env: { ...settings.env, PYTHONHOME: undefined, PYTHONPATH: undefined },
        outputBufferBytes: 8 * 1024 * 1024,
        runId: options.runId,
        contextId: options.contextId,
      };
    };
    if (command !== 'call') {
      return this.shell.invoke({
        ...spawn(command, args),
        timeoutMs: GPU_CONTROL_COMMANDS.has(command) ? GPU_CONTROL_TIMEOUT_MS : settings.noProgressTimeoutMs,
        abortSignal: options.abortSignal,
      });
    }
    const requestId = `gpu-agent-${randomUUID()}`;
    const context = options.contextId ? ['--daemon-context', options.contextId] : [];
    return watchGpuOperation({
      shell: this.shell,
      invocation: spawn(command, [
        ...args,
        '--no-progress-ms',
        String(settings.noProgressTimeoutMs),
        '--request-id',
        requestId,
        '--progress-stream',
      ]),
      operation: args[0] ?? 'call',
      requestId,
      ...(options.contextId ? { contextId: options.contextId } : {}),
      cancel: () =>
        this.shell.invoke({
          ...spawn('daemon', ['cancel', '--request-id', requestId, ...context]),
          timeoutMs: GPU_CANCEL_TIMEOUT_MS,
        }),
      signal: options.abortSignal,
      onProgress: options.onProgress,
    });
  }

  onInvocationTrace(listener: (trace: ToolTraceEntry) => void): () => void {
    this.traceListeners.add(listener);
    return () => {
      this.traceListeners.delete(listener);
    };
  }

  private emitInvocationTrace(request: ToolCallRequest, result: ToolCallResult): void {
    const trace: ToolTraceEntry = {
      traceId: result.trace_id || generateEventId('tool-trace'),
      turnId: request.turnId,
      toolName: request.toolName,
      args: request.args,
      result,
      timestamp: nowMs(),
      contextId: request.contextId ?? '',
      runtimeOwner: request.runtimeOwner ?? '',
      ownerLeaseId: request.ownerLeaseId,
    };

    for (const listener of this.traceListeners) {
      listener(trace);
    }
  }

  async call(request: ToolCallRequest): Promise<ToolCallResult> {
    const startTime = nowMs();
    let response: ToolCallResult;

    try {
      const cliArgs: string[] = [request.toolName];
      const effectiveArgs: Record<string, unknown> = {
        ...request.args,
      };

      if (request.contextId && effectiveArgs['context_id'] === undefined) {
        effectiveArgs['context_id'] = request.contextId;
      }
      if (request.runtimeOwner && effectiveArgs['runtime_owner'] === undefined) {
        effectiveArgs['runtime_owner'] = request.runtimeOwner;
      }
      if (request.ownerLeaseId && effectiveArgs['owner_lease_id'] === undefined) {
        effectiveArgs['owner_lease_id'] = request.ownerLeaseId;
      }

      if (Object.keys(effectiveArgs).length > 0) {
        cliArgs.push('--args-json', JSON.stringify(effectiveArgs));
      }

      if (request.contextId) {
        cliArgs.push('--daemon-context', request.contextId);
      }

      const result = await this.executeCLI('call', cliArgs, {
        runId: request.runId,
        contextId: request.contextId,
        abortSignal: request.abortSignal,
      });

      request.abortSignal?.throwIfAborted();
      const envelope = parseGpuNativeResult(result);
      const artifacts = ToolArtifactsSchema.safeParse(envelope.artifacts);
      if (!artifacts.success)
        throw new AppError('GPU_CLI_PROTOCOL', `invalid artifacts: ${z.prettifyError(artifacts.error)}`);
      response = {
        ok: true,
        data: envelope.data,
        artifacts: artifacts.data,
        duration_ms: nowMs() - startTime,
        trace_id: generateEventId('tool'),
      };
      this.emitInvocationTrace(request, response);
      return response;
    } catch (error) {
      response = {
        ok: false,
        data: null as unknown as Record<string, unknown>,
        artifacts: [],
        error: {
          code: 'EXECUTION_ERROR',
          message: error instanceof Error ? error.message : String(error),
          category: 'internal',
        },
        duration_ms: nowMs() - startTime,
        trace_id: generateEventId('tool'),
      };
      this.emitInvocationTrace(request, response);
      return response;
    }
  }

  abortRun(runId: string): void {
    this.shell.abortRun(runId);
  }

  terminateAll(): void {
    this.shell.terminateAll();
  }
}

export const gpuCliInvokerService = new GpuCliInvokerService();

// 工具调用请求
export interface ToolCallRequest {
  toolName: string;
  args: Record<string, unknown>;
  turnId?: string;
  contextId?: string;
  runtimeOwner?: string;
  ownerLeaseId?: string;
  runId?: string;
  abortSignal?: AbortSignal;
}

// 工具目录
export interface ToolCatalog {
  schema_version: string;
  source_path?: string;
  tool_count?: number;
  generated_at?: string;
  tools: GpuOperationDefinition[];
  fingerprint: string;
  namespaces: Record<
    ToolNamespace,
    {
      description: string;
      groups: string[];
    }
  >;
  runtime?: ToolRuntimeMetadata;
}

/**
 * Tool Types - 工具层相关类型定义
 */

// 工具命名空间
export type ToolNamespace = string;
