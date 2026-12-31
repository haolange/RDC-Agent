import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { settingsService } from '../settings/settings-core/SettingsService';
import { shellInvocationService } from '../tools/ShellInvocationService';
import { runtimeLogService } from '../runtime/RuntimeLogService';
import { gpuCliInvokerService } from './GpuCliInvokerService';
import { parseGpuNativeResult, GpuNativeFailure } from './GpuNativeProtocol';
import { freezeGpuTurnBinding } from './GpuTurnBindings';
import { withGpuHostRuntimeEnv } from './withGpuHostRuntimeEnv';
import { closeOwnedRemoteCapture } from './GpuCaptureClose';
/**
 * GpuSessionService - GPU runtime context state and fixed native CLI lifecycle.
 */

import {
  assertRemotePreparationContract,
  connectSessionReplayDevice,
  inspectSessionReplayInstallation,
  remotePreparationBindingIdentity,
  revalidateSessionReplayDevice,
  type GpuRemoteConnection,
  type GpuRemoteProgress,
  type RemoteInstallationInspection,
} from './GpuRemoteConnection';
import { setGpuRuntimeContextForSession, getDelegatedChildSessionId } from './GpuRuntimeContextRegistry';
import {
  forgetOwnedGpuDaemon,
  gpuContextProcessesExited,
  rememberOwnedGpuDaemon,
  type GpuContextProcesses,
} from './OwnedGpuDaemonRegistry';
import { hostGpuIntermediateRoot, GPU_INTERMEDIATE_ROOT_ENV } from './withGpuHostRuntimeEnv';
import type {
  CaptureDescriptor,
  ContextSnapshot,
  OpenedCaptureState,
  OpenedCapturePreview,
  OpenedCapturePreviewAttempt,
  OpenedCapturePreviewError,
  OpenProjectInputRequest,
  GpuRuntimeContext,
  SessionScope,
} from '@shared/types/session';
import type { ReplayDeviceEntry } from '@shared/types/device';
import type { GpuTurnBinding } from './GpuTurnBindings';
import type { GpuOperationFrame } from './GpuOperationWatcher';

interface PreviewLoadResult {
  preview: OpenedCapturePreview | null;
  error: OpenedCapturePreviewError | null;
  attempts: OpenedCapturePreviewAttempt[];
}

const DEFAULT_RUNTIME_OWNER = 'gpu-agent';

async function callNative(
  operation: string,
  args: Record<string, unknown>,
  contextId: string,
  binding: GpuTurnBinding,
  signal?: AbortSignal,
  onProgress?: (frame: GpuOperationFrame) => void,
): Promise<{ ok: boolean; data: Record<string, unknown>; error?: string }> {
  signal?.throwIfAborted();
  const result = await gpuCliInvokerService.executeCLI(
    'call',
    [operation, '--args-json', JSON.stringify(args), '--daemon-context', contextId],
    { contextId, abortSignal: signal, settings: binding.cli, onProgress },
  );
  try {
    signal?.throwIfAborted();
    const payload = parseGpuNativeResult(result, contextId, operation);
    if (
      operation === 'capture.open_file' &&
      (typeof payload.data.capture_file_id !== 'string' || !payload.data.capture_file_id)
    )
      throw new AppError('GPU_CLI_PROTOCOL', 'capture_file_id is required.');
    if (
      operation === 'capture.open_replay' &&
      (typeof payload.data.session_id !== 'string' || !payload.data.session_id)
    )
      throw new AppError('GPU_CLI_PROTOCOL', 'session_id is required.');
    if (operation === 'capture.open_replay' && payload.data.capture_file_id !== args.capture_file_id)
      throw new AppError('GPU_CAPTURE_MISMATCH', 'replay capture identity does not match the opened file.');
    return { ok: true, data: payload.data };
  } catch (error) {
    if (error instanceof GpuNativeFailure) throw error;
    return { ok: false, data: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

/** A remote open moves the capture to the device first; only GPU Tool's own transfer stages change the phase. */
function captureOpenProgress(onStage: GpuLifecycleOptions['onStage']) {
  return (frame: GpuOperationFrame) => {
    if (frame.kind !== 'progress') return;
    if (frame.stage === 'capture_transfer_started' || frame.stage === 'capture_transfer_progress')
      onStage?.('transferring');
    else if (frame.stage === 'capture_transfer_done' || frame.stage === 'capture_open_done') onStage?.('opening');
  };
}

const emptyPreviewLoadResult = (): PreviewLoadResult => ({
  preview: null,
  error: null,
  attempts: [],
});

export interface GpuLifecycleOptions extends GpuRemoteProgress {
  expectedGeneration?: number;
  expectedCaptureSha256?: string;
  /** Hash of the input bytes the caller verified; recorded with every operation on the replay. */
  captureSha256?: string;
  onStage?: (stage: 'connecting' | 'opening' | 'transferring') => void;
  onDaemonStopped?: (receipt: { contextId: string; stopped: true }) => void | Promise<void>;
  /** The context's daemon and worker the caller verified as gone; closing re-verifies them and runs nothing native. */
  exitedProcesses?: GpuContextProcesses;
  binding?: GpuTurnBinding;
  signal?: AbortSignal;
  expectedBindingIdentity?: string;
}

function withCapture(
  runtimeContext: GpuRuntimeContext,
  { captureSha256 }: GpuLifecycleOptions,
  { filePath }: OpenProjectInputRequest,
): GpuRuntimeContext {
  return captureSha256
    ? { ...runtimeContext, captureSha256, captureFileName: path.basename(filePath) }
    : runtimeContext;
}

export class GpuSessionRuntime {
  private contextId: string | null = null;
  private ownerScope: SessionScope | null = null;
  private lifecycleBinding: GpuTurnBinding | undefined;
  private runtimeOwner: string | null = null;
  private ownerLeaseId: string | null = null;
  private captures: CaptureDescriptor[] = [];
  private activeCaptureId: string | null = null;
  private deviceLabel = 'Local';
  private replayDevice: ReplayDeviceEntry | null = null;
  private remoteStatus: 'connected' | 'online' | 'disconnected' | 'error' = 'disconnected';
  private openedCapture: OpenedCaptureState | null = null;
  private runtimeContext: GpuRuntimeContext | null = null;
  private remoteConnection: GpuRemoteConnection | null = null;

  async openProjectInput(
    request: OpenProjectInputRequest,
    options: GpuLifecycleOptions = {},
  ): Promise<OpenedCaptureState> {
    options.signal?.throwIfAborted();
    const replayDevice = request.replayDevice;
    const isRemoteReplay = replayDevice.type === 'android';
    const scope = { projectId: request.projectId, sessionId: request.sessionId };
    if (isRemoteReplay) {
      if (!this.isOwnedBy(scope) || !this.remoteConnection || this.remoteConnection.deviceId !== replayDevice.id) {
        throw new AppError('GPU_DEVICE_NOT_PREPARED');
      }
      const currentBinding = await this.resolveBinding(options);
      if (
        JSON.stringify(currentBinding.cli) !== JSON.stringify(this.lifecycleBinding?.cli) ||
        currentBinding.definitionsFingerprint !== this.lifecycleBinding?.definitionsFingerprint
      )
        throw new AppError('GPU_CLI_BINDING_CHANGED');
      if (this.runtimeContext) {
        const previous = this.runtimeContext;
        if (!previous.captureFileId || !previous.replaySessionId)
          throw new AppError('GPU_SWITCH_IDENTITY_INVALID', 'capture and replay identities are required.');
        await closeOwnedRemoteCapture({
          scope,
          contextId: this.contextId!,
          replaySessionId: previous.replaySessionId,
          captureFileId: previous.captureFileId,
          binding: currentBinding,
          signal: options.signal,
          onClosed: () => {
            setGpuRuntimeContextForSession(scope.sessionId, null);
            this.openedCapture = null;
            this.runtimeContext = null;
            this.captures = [];
            this.activeCaptureId = null;
          },
          onUnconfirmed: () => {
            if (this.openedCapture) this.openedCapture = { ...this.openedCapture, status: 'error' };
          },
        });
      }
    } else {
      await this.closeOrReplaceOpenedCapture(options);
      this.lifecycleBinding = await this.resolveBinding(options);
      const allocated = 'gpu-' + randomUUID();
      await this.ensureOwnedDaemon(allocated, this.lifecycleBinding, options.signal);
      this.contextId = allocated;
      this.ownerScope = scope;
    }
    options = { ...options, binding: this.lifecycleBinding };
    const allocatedContextId = this.contextId!;
    const preparedRemote = this.remoteConnection;
    const capture: CaptureDescriptor = {
      id: request.inputId,
      filePath: request.filePath,
      role: 'primary',
      backendHint: isRemoteReplay ? 'remote' : 'local',
      status: 'pending',
      ownerSessionId: request.sessionId,
    };

    this.captures = [capture];
    this.activeCaptureId = capture.id;
    this.replayDevice = replayDevice;
    this.deviceLabel = replayDevice.label;
    this.remoteStatus = 'disconnected';

    let resultData: Record<string, unknown>;
    let runtimeContext: GpuRuntimeContext;
    try {
      options.onStage?.('opening');
      if (isRemoteReplay) {
        if (!preparedRemote?.contextId || !preparedRemote.remoteId || preparedRemote.contextId !== allocatedContextId) {
          throw new Error('Remote replay requires a prepared remote context and remoteId.');
        }
        const onProgress = captureOpenProgress(options.onStage);
        const openedFile = await callNative(
          'capture.open_file',
          { file_path: request.filePath, read_only: true },
          allocatedContextId,
          options.binding!,
          options.signal,
          onProgress,
        );
        const result = openedFile.ok
          ? await callNative(
              'capture.open_replay',
              { capture_file_id: openedFile.data.capture_file_id, options: { remote_id: preparedRemote.remoteId } },
              allocatedContextId,
              options.binding!,
              options.signal,
              onProgress,
            )
          : openedFile;
        if (!result.ok) {
          throw new Error(result.error ?? 'Remote replay open failed.');
        }
        if (result.data.remote_id !== preparedRemote.remoteId)
          throw new AppError('GPU_REMOTE_MISMATCH', 'remote replay identity does not match the selected connection.');
        resultData = {
          ...result.data,
          backend: 'remote',
          remote_status: 'online',
          device_id: replayDevice.id,
          device_label: replayDevice.label,
          context_id: result.data.context_id,
        };
      } else {
        const openedFile = await callNative(
          'capture.open_file',
          { file_path: request.filePath, read_only: true },
          allocatedContextId,
          options.binding!,
          options.signal,
        );
        const result = openedFile.ok
          ? await callNative(
              'capture.open_replay',
              { capture_file_id: openedFile.data.capture_file_id, options: {} },
              allocatedContextId,
              options.binding!,
              options.signal,
            )
          : openedFile;
        if (!result.ok) {
          throw new Error(result.error ?? 'Local capture open failed.');
        }
        resultData = result.data;
      }
      options.signal?.throwIfAborted();
      runtimeContext = this.extractRuntimeContext(resultData, {
        backend: isRemoteReplay ? 'remote' : 'local',
        deviceId: replayDevice.id,
        deviceLabel: replayDevice.label,
      });
      if (runtimeContext.contextId !== allocatedContextId)
        throw new AppError('GPU_CONTEXT_MISMATCH', 'native operation returned a different owning context.');
      if (isRemoteReplay && runtimeContext.remoteId !== preparedRemote?.remoteId)
        throw new AppError('GPU_REMOTE_MISMATCH', 'native replay belongs to a different remote.');
    } catch (error) {
      capture.status = 'error';
      this.captures = [capture];
      this.remoteStatus = 'error';
      // Keep the allocated context until an explicit close is confirmed, even after partial open failure.
      throw error;
    }

    this.applyRuntimeContext(withCapture(runtimeContext, options, request), request.sessionId, request.projectId);
    const captureIndex = this.captures.findIndex((item) => item.id === capture.id);
    this.captures[captureIndex] = {
      ...this.captures[captureIndex],
      captureFileId: runtimeContext.captureFileId,
      status: 'open',
      sessionId: runtimeContext.replaySessionId,
      replaySessionId: runtimeContext.replaySessionId,
      contextId: runtimeContext.contextId,
    };

    const previewResult = emptyPreviewLoadResult();

    const openedCapture = this.createOpenedCaptureState(
      request.projectId,
      request.sessionId,
      request.inputId,
      request.filePath,
      replayDevice,
      previewResult,
    );
    this.openedCapture = openedCapture;
    return openedCapture;
  }

  async closeOrReplaceOpenedCapture(options: GpuLifecycleOptions = {}): Promise<void> {
    const previousCapture = this.openedCapture;
    await this.teardownRuntime(options);
    this.resetRuntimeState(previousCapture);
    if (previousCapture) {
      runtimeLogService.log({
        scope: 'app',
        namespace: 'capture',
        severity: 'info',
        title: 'Capture replaced',
        summary: `${previousCapture.inputId} 的打开态已清理。`,
        projectId: previousCapture.projectId,
        raw: previousCapture,
      });
    }
  }

  rebindInput(inputId: string, filePath: string): void {
    if (!this.openedCapture) return;
    this.openedCapture = { ...this.openedCapture, inputId, filePath, captureId: inputId };
    this.captures = this.captures.map((capture) => ({ ...capture, id: inputId, filePath }));
    this.activeCaptureId = inputId;
  }
  async switchActiveCapture(captureId: string): Promise<void> {
    const capture = this.captures.find((item) => item.id === captureId);
    if (!capture) {
      throw new Error(`Capture ${captureId} not found`);
    }

    if (capture.status === 'pending') {
      throw new Error(`Capture ${captureId} has not been opened by the configured GPU Tool.`);
    }

    this.activeCaptureId = captureId;
  }

  private async resolveBinding(options: GpuLifecycleOptions): Promise<GpuTurnBinding> {
    if (options.binding) return options.binding;
    const cli = withGpuHostRuntimeEnv(structuredClone(settingsService.snapshot().user.tooling.gpuCli));
    const catalog = await gpuCliInvokerService.loadCatalog(cli);
    options.signal?.throwIfAborted();
    return freezeGpuTurnBinding(cli, catalog.tools);
  }

  async prepareReplayDevice(
    scope: SessionScope,
    device: ReplayDeviceEntry,
    options: GpuLifecycleOptions = {},
  ): Promise<void> {
    options.signal?.throwIfAborted();
    if (device.type === 'local') {
      if (this.openedCapture) {
        if (this.isOwnedBy(scope) && this.replayDevice?.id === device.id) return;
        throw new AppError('GPU_CAPTURE_CLOSE_REQUIRED');
      }
      await this.closeOrReplaceOpenedCapture(options);
      this.ownerScope = scope;
      this.replayDevice = device;
      this.deviceLabel = device.label;
      return;
    }
    const binding = await this.resolveBinding(options);
    assertRemotePreparationContract(binding);
    if (
      options.expectedBindingIdentity &&
      remotePreparationBindingIdentity(binding) !== options.expectedBindingIdentity
    ) {
      throw new AppError('GPU_DEVICE_CONFIRMATION_STALE', 'native CLI or catalog changed before execution.');
    }
    if (
      this.openedCapture &&
      (!this.isOwnedBy(scope) ||
        this.remoteConnection?.deviceId !== device.id ||
        JSON.stringify(binding.cli) !== JSON.stringify(this.lifecycleBinding?.cli) ||
        binding.definitionsFingerprint !== this.lifecycleBinding?.definitionsFingerprint)
    )
      throw new AppError('GPU_CAPTURE_CLOSE_REQUIRED');
    if (
      this.remoteConnection &&
      this.isOwnedBy(scope) &&
      this.remoteConnection.deviceId === device.id &&
      JSON.stringify(binding.cli) === JSON.stringify(this.lifecycleBinding?.cli) &&
      binding.definitionsFingerprint === this.lifecycleBinding?.definitionsFingerprint
    ) {
      const connection = this.remoteConnection;
      if (connection.contextId !== this.contextId || connection.serial !== device.serial)
        throw new AppError('GPU_REMOTE_IDENTITY_MISMATCH', 'prepared remote binding changed.');
      await revalidateSessionReplayDevice(connection, binding, options.signal);
      if (this.remoteConnection !== connection || this.contextId !== connection.contextId || !this.isOwnedBy(scope)) {
        throw new AppError('GPU_REMOTE_IDENTITY_MISMATCH', 'prepared remote binding changed during verification.');
      }
      return;
    }
    await this.closeOrReplaceOpenedCapture(options);
    this.ownerScope = scope;
    this.replayDevice = device;
    this.deviceLabel = device.label;
    this.lifecycleBinding = binding;
    const contextId = 'gpu-' + randomUUID();
    await this.ensureOwnedDaemon(contextId, binding, options.signal);
    this.contextId = contextId;
    this.remoteConnection = await connectSessionReplayDevice(device, contextId, binding, options.signal, options);
    this.remoteStatus = 'connected';
  }

  async inspectReplayDeviceInstallation(
    scope: SessionScope,
    device: ReplayDeviceEntry,
    options: GpuLifecycleOptions,
  ): Promise<RemoteInstallationInspection> {
    const binding = await this.resolveBinding(options);
    assertRemotePreparationContract(binding);
    if (
      !options.expectedBindingIdentity ||
      remotePreparationBindingIdentity(binding) !== options.expectedBindingIdentity
    ) {
      throw new AppError(
        'GPU_DEVICE_CONFIRMATION_STALE',
        'installation inspection requires the original CLI and catalog.',
      );
    }
    if (this.openedCapture) throw new AppError('GPU_CAPTURE_CLOSE_REQUIRED');
    await this.closeOrReplaceOpenedCapture(options);
    this.ownerScope = scope;
    this.replayDevice = device;
    this.deviceLabel = device.label;
    this.lifecycleBinding = binding;
    const contextId = 'gpu-' + randomUUID();
    await this.ensureOwnedDaemon(contextId, binding, options.signal);
    this.contextId = contextId;
    return inspectSessionReplayInstallation(device, contextId, binding, options.signal);
  }

  isPreparedFor(scope: SessionScope, deviceId: string): boolean {
    return (
      this.isOwnedBy(scope) &&
      this.replayDevice?.id === deviceId &&
      (this.replayDevice.type === 'local' || this.remoteConnection !== null)
    );
  }

  private extractRuntimeContext(
    data: Record<string, unknown>,
    fallback: { backend: 'local' | 'remote'; deviceId?: string; deviceLabel?: string },
  ): GpuRuntimeContext {
    const contextId = this.readString(data, ['context_id']);
    if (!contextId || contextId === 'default') {
      throw new Error('GPU native result must include a non-default owning context_id.');
    }
    const replaySessionId = this.readString(data, ['session_id']);
    if (!replaySessionId) throw new Error('GPU native result must include native replay session_id.');
    const runtimeOwner = this.readString(data, ['runtime_owner']) ?? DEFAULT_RUNTIME_OWNER;
    const ownerLeaseId = this.readString(data, ['owner_lease_id']) ?? `${DEFAULT_RUNTIME_OWNER}:${contextId}`;
    return {
      contextId,
      runtimeOwner,
      ownerLeaseId,
      replaySessionId,
      captureFileId: this.readString(data, ['capture_file_id']),
      captureId: this.readString(data, ['capture_id']),
      backend: this.readString(data, ['backend']) === 'remote' ? 'remote' : fallback.backend,
      deviceId: this.readString(data, ['device_id']) ?? fallback.deviceId,
      deviceLabel: this.readString(data, ['device_label']) ?? fallback.deviceLabel,
      remoteId: this.readString(data, ['remote_id']),
      remoteStatus: this.normalizeRemoteStatus(this.readString(data, ['remote_status'])),
      updatedAt: Date.now(),
      raw: data,
    };
  }

  private applyRuntimeContext(
    runtimeContext: GpuRuntimeContext,
    sessionId?: string | null,
    projectId?: string | null,
  ): void {
    this.runtimeContext = runtimeContext;
    // Lease registry is session-scoped only; empty sessionId is fail-closed (service-local summary only).
    if (sessionId?.trim()) {
      setGpuRuntimeContextForSession(sessionId, runtimeContext, { projectId: projectId ?? null });
    }
    this.contextId = runtimeContext.contextId;
    this.runtimeOwner = runtimeContext.runtimeOwner;
    this.ownerLeaseId = runtimeContext.ownerLeaseId;
    this.remoteStatus =
      runtimeContext.remoteStatus ?? (runtimeContext.backend === 'remote' ? 'online' : 'disconnected');
    this.deviceLabel = runtimeContext.deviceLabel ?? this.deviceLabel;
  }

  private readString(source: Record<string, unknown>, keys: string[]): string | undefined {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) {
        return value;
      }
    }
    return undefined;
  }

  private normalizeRemoteStatus(value: string | undefined): GpuRuntimeContext['remoteStatus'] {
    return value === 'connected' || value === 'online' || value === 'disconnected' || value === 'error'
      ? value
      : undefined;
  }

  private snapshotContext(): ContextSnapshot {
    const activeCapture = this.captures.find((capture) => capture.id === this.activeCaptureId);
    return {
      contextId: this.contextId ?? '',
      sessionId: activeCapture?.sessionId ?? '',
      ownerSessionId: this.ownerScope?.sessionId ?? null,
      backend: this.replayDevice?.type === 'android' ? 'remote' : 'local',
      remoteStatus: this.replayDevice?.type === 'android' ? this.remoteStatus : undefined,
      runtimeOwner: this.runtimeOwner ?? '',
      ownerLeaseId: this.ownerLeaseId ?? '',
      captureDescriptors: [...this.captures],
      activeCapture: this.activeCaptureId ?? '',
      deviceLabel: this.deviceLabel,
      runtimeContext: this.runtimeContext ? { ...this.runtimeContext } : null,
    };
  }

  snapshotContextForSession(scope: SessionScope): ContextSnapshot | null {
    return this.isOwnedBy(scope) ? this.snapshotContext() : null;
  }

  snapshotOpenedCaptureForSession(scope: SessionScope): OpenedCaptureState | null {
    return this.isOwnedBy(scope) && this.openedCapture ? { ...this.openedCapture } : null;
  }

  async clearOpenedCaptureForSession(scope: SessionScope, options: GpuLifecycleOptions = {}): Promise<boolean> {
    if (!this.isOwnedBy(scope)) return false;
    await this.closeOrReplaceOpenedCapture(options);
    return true;
  }

  private isOwnedBy(scope: SessionScope): boolean {
    return this.ownerScope?.projectId === scope.projectId && this.ownerScope.sessionId === scope.sessionId;
  }
  getCaptureDescriptors(): CaptureDescriptor[] {
    return [...this.captures];
  }

  getCliSettings() {
    return this.lifecycleBinding?.cli;
  }
  getPreparationBindingIdentity(): string | null {
    return this.lifecycleBinding ? remotePreparationBindingIdentity(this.lifecycleBinding) : null;
  }
  getContextId(): string | null {
    return this.contextId;
  }

  getRuntimeOwner(): string | null {
    return this.runtimeOwner;
  }

  getOwnerLeaseId(): string | null {
    return this.ownerLeaseId;
  }

  private createOpenedCaptureState(
    projectId: string,
    ownerSessionId: string | null,
    inputId: string,
    filePath: string,
    replayDevice: ReplayDeviceEntry,
    previewResult: PreviewLoadResult,
  ): OpenedCaptureState {
    const activeCapture = this.captures.find((capture) => capture.id === this.activeCaptureId) ?? this.captures[0];
    return {
      projectId,
      ownerSessionId,
      inputId,
      filePath,
      captureId: activeCapture?.id ?? inputId,
      captureFileId: activeCapture?.captureFileId,
      sessionId: activeCapture?.sessionId ?? '',
      contextId: this.contextId ?? '',
      replaySessionId: activeCapture?.replaySessionId ?? '',
      backend: activeCapture?.backendHint ?? 'local',
      deviceId: replayDevice.id,
      deviceLabel: replayDevice.label,
      status: activeCapture?.status === 'error' ? 'error' : 'open',
      openedAt: Date.now(),
      preview: previewResult.preview,
      previewError: previewResult.error,
      previewAttempts: previewResult.attempts,
      runtimeContext: this.runtimeContext ? { ...this.runtimeContext } : null,
    };
  }

  private async teardownRuntime(options: GpuLifecycleOptions = {}): Promise<void> {
    options = { ...options, binding: this.lifecycleBinding ?? options.binding };
    const ownerSessionId = this.ownerScope?.sessionId;
    if (ownerSessionId && getDelegatedChildSessionId(ownerSessionId)) {
      throw new AppError('GPU_LEASE_DUAL_OWNER', 'join delegated execution before capture lifecycle changes.');
    }
    if (this.contextId && shellInvocationService.hasUnconfirmedProcesses(this.contextId))
      throw new AppError('GPU_RECOVERY_BLOCKED', 'native process exit has not been observed.');
    const previousContext = this.runtimeContext;
    if (options.exitedProcesses && this.contextId) {
      // A daemon that is gone cannot clear or stop itself; its exit is the confirmation the native close would give.
      if (!gpuContextProcessesExited(options.exitedProcesses))
        throw new AppError('GPU_CLOSE_FAILED', 'the replay processes are still running; ownership is retained.');
      await options.onDaemonStopped?.({ contextId: this.contextId, stopped: true });
      forgetOwnedGpuDaemon(this.contextId);
      return;
    }

    let closeOk = true;
    let closeError = '';

    // Stage 1: graceful close via the canonical session operation.
    if (previousContext) {
      const result = await callNative(
        'session.clear_context',
        {},
        previousContext.contextId,
        options.binding!,
        options.signal,
      );
      closeOk = result.ok;
      closeError = result.error ?? '';
      if (!result.ok) {
        runtimeLogService.log({
          scope: 'app',
          namespace: 'context',
          severity: 'warning',
          title: 'GPU runtime close warning',
          summary: result.error ?? 'Session clear failed.',
          raw: result,
        });
      }
    } else if (this.contextId) {
      const result = await callNative('session.clear_context', {}, this.contextId, options.binding!, options.signal);
      closeOk = result.ok;
      closeError = result.error ?? '';
    } else {
      return;
    }

    if (!closeOk)
      throw new AppError(
        'GPU_CLOSE_FAILED',
        `${closeError || 'runtime close was not confirmed'}; ownership is retained.`,
      );
    if (this.contextId) {
      const cli = options.binding?.cli;
      if (!cli?.enabled || !cli.command)
        throw new AppError('GPU_CLOSE_FAILED', 'owning CLI is unavailable for daemon shutdown.');
      const response = parseGpuNativeResult(
        await gpuCliInvokerService.executeCLI('daemon', ['stop', '--daemon-context', this.contextId], {
          contextId: this.contextId,
          abortSignal: options.signal,
          settings: cli,
        }),
        this.contextId,
        'gpu_tool.daemon.stop',
      );
      options.signal?.throwIfAborted();
      if (response.data.stopped !== true) throw new AppError('GPU_CLOSE_FAILED', 'daemon shutdown was not confirmed.');
      await options.onDaemonStopped?.({ contextId: this.contextId, stopped: true });
      forgetOwnedGpuDaemon(this.contextId);
    }
  }

  private async ensureOwnedDaemon(contextId: string, binding: GpuTurnBinding, signal?: AbortSignal): Promise<void> {
    const cli = binding.cli;
    if (!cli.enabled || !cli.command)
      throw new AppError('GPU_CLOSE_FAILED', 'owning CLI is unavailable for daemon start.');
    signal?.throwIfAborted();
    const payload = parseGpuNativeResult(
      await gpuCliInvokerService.executeCLI('daemon', ['start', '--daemon-context', contextId], {
        contextId,
        abortSignal: signal,
        settings: cli,
      }),
      contextId,
      'gpu_tool.daemon.start',
    );
    const state =
      payload.data.state && typeof payload.data.state === 'object' && !Array.isArray(payload.data.state)
        ? (payload.data.state as Record<string, unknown>)
        : {};
    const ownerPid = Number(payload.data.owner_pid ?? state.owner_pid ?? 0);
    if (ownerPid !== process.pid)
      throw new AppError('GPU_CLOSE_FAILED', 'daemon start did not bind the application owner_pid.');
    // Workers start on first use, so a new daemon records none; the registry keeps the replay worker.
    const workers =
      state.workers && typeof state.workers === 'object' ? (state.workers as { renderdoc?: unknown }) : {};
    const worker =
      workers.renderdoc && typeof workers.renderdoc === 'object'
        ? (workers.renderdoc as { pid?: unknown; birth?: unknown })
        : {};
    const birth = (value: unknown): string => (typeof value === 'string' ? value : '');
    rememberOwnedGpuDaemon({
      contextId,
      command: cli.command,
      intermediateRoot: cli.env[GPU_INTERMEDIATE_ROOT_ENV] || hostGpuIntermediateRoot(),
      ownerPid,
      ownerBirth: birth(state.owner_birth),
      daemonPid: Number(state.pid ?? 0),
      daemonBirth: birth(state.birth),
      workerPid: Number(worker.pid ?? 0),
      workerBirth: birth(worker.birth),
      startedAt: Date.now(),
    });
  }

  private resetRuntimeState(previousCapture: OpenedCaptureState | null): void {
    this.openedCapture = null;
    this.remoteConnection = null;
    this.contextId = null;
    this.ownerScope = null;
    this.lifecycleBinding = undefined;
    this.runtimeOwner = null;
    this.ownerLeaseId = null;
    this.captures = [];
    this.activeCaptureId = null;
    this.deviceLabel = 'Local';
    this.replayDevice = null;
    this.remoteStatus = 'disconnected';
    this.runtimeContext = null;
    if (previousCapture?.ownerSessionId) {
      setGpuRuntimeContextForSession(previousCapture.ownerSessionId, null);
    }

    if (previousCapture) {
      this.openedCapture = null;
    }
  }
}
