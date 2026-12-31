import type { GpuOperationProgress } from '@shared/types/agentRuntime';
import type { GpuOperationFrame } from './GpuOperationWatcher';

/** Progress reaches the Working row at most this often; the last state before a pause is always delivered. */
export const GPU_PROGRESS_UPDATE_INTERVAL_MS = 1_000;

/** The partial result a `gpu` call reports while it runs; AgentEventBridge turns it into `tool.progress`. */
export interface GpuProgressUpdate {
  kind: 'gpu-operation-progress';
  progress: GpuOperationProgress;
}

export function isGpuProgressUpdate(value: unknown): value is GpuProgressUpdate {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'gpu-operation-progress' &&
    !!(value as { progress?: unknown }).progress
  );
}

/**
 * Folds an operation's frames into one current state and reports it at most once a second. Heartbeats only matter
 * when they change whether the operation is queued or running; progress and native-call frames are what make it
 * "not quiet", so only they move `lastProgressAt`.
 */
export function createGpuProgressReporter(operation: string, onUpdate: (update: GpuProgressUpdate) => void) {
  const startedAt = Date.now();
  let state: GpuOperationProgress = {
    operation,
    state: 'queued',
    stage: null,
    progressPct: null,
    nativeCall: null,
    startedAt,
    lastProgressAt: startedAt,
  };
  let lastSentAt = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => {
    timer = undefined;
    lastSentAt = Date.now();
    onUpdate({ kind: 'gpu-operation-progress', progress: state });
  };
  return {
    onFrame(frame: GpuOperationFrame): void {
      if (disposed) return;
      if (frame.kind === 'heartbeat') {
        if (frame.state === state.state) return;
        state = { ...state, state: frame.state };
      } else if (frame.kind === 'progress') {
        state = {
          ...state,
          state: 'running',
          operation: frame.operation,
          stage: frame.stage,
          progressPct: frame.progress_pct,
          lastProgressAt: Date.now(),
        };
      } else {
        state = { ...state, state: 'running', nativeCall: frame.name, lastProgressAt: Date.now() };
      }
      if (timer) return;
      const wait = GPU_PROGRESS_UPDATE_INTERVAL_MS - (Date.now() - lastSentAt);
      if (wait <= 0) send();
      else timer = setTimeout(send, wait);
    },
    /** The call settled: its final result replaces progress, so nothing more is reported. */
    dispose(): void {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
