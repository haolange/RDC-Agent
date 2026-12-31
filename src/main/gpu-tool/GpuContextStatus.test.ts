import { beforeEach, expect, it, vi } from 'vitest';

const executeCLI = vi.hoisted(() => vi.fn());
vi.mock('./GpuCliInvokerService', () => ({ gpuCliInvokerService: { executeCLI } }));

import { stuckContextStatus } from '../testing/gpuContextStatusFixture';
import { readGpuContextStatus, gpuRecoveryObservation } from './GpuContextStatus';
import { parseGpuNativeResult } from './GpuNativeProtocol';
import { observedGpuProcessIdentity } from './GpuProcessIdentity';

const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};

const envelope = (data: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify({ ok: true, schema_version: '3.0.0', result_kind: 'gpu_tool.context.status', data }),
  stderr: '',
  duration_ms: 1,
});

beforeEach(() => executeCLI.mockReset());

it('reads the context status through the read-only control command, never an operation call', async () => {
  executeCLI.mockResolvedValue(envelope(stuckContextStatus()));
  const status = await readGpuContextStatus({ contextId: 'ctx', settings: cli });
  expect(executeCLI).toHaveBeenCalledOnce();
  expect(executeCLI).toHaveBeenCalledWith('context', ['status', '--daemon-context', 'ctx'], {
    settings: cli,
    abortSignal: undefined,
  });
  expect(gpuRecoveryObservation(status, 'replay')).toEqual({
    source: 'daemon',
    daemon: { state: 'alive', pid: 10, start_generation: 'windows-filetime:1' },
    worker: { state: 'exited', pid: 11, start_generation: 'windows-filetime:2' },
    replaySession: {
      isLive: false,
      requiresRestart: true,
      workerExit: {
        pid: 11,
        startGeneration: 'windows-filetime:2',
        reason: 'no_progress',
        traceId: 'trace',
        requestId: 'gpu-agent-1',
        stackLogPath: '/state/worker_renderdoc_ctx.log',
      },
    },
  });
});

it('rejects a status of another context or with fields outside the public contract', async () => {
  executeCLI.mockResolvedValueOnce(envelope({ ...stuckContextStatus(), context_id: 'other' }));
  await expect(readGpuContextStatus({ contextId: 'ctx', settings: cli })).rejects.toThrow('GPU_CONTEXT_MISMATCH');
  const extra = stuckContextStatus();
  executeCLI.mockResolvedValueOnce(
    envelope({ ...extra, workers: { ...extra.workers, tools: { ...extra.workers.tools, birth: 'x' } } }),
  );
  await expect(readGpuContextStatus({ contextId: 'ctx', settings: cli })).rejects.toThrow('GPU_CLI_PROTOCOL');
});

it('remembers the process identity each successful call reported for its daemon context', () => {
  const identity = {
    status: 'available',
    daemon: { pid: 20, start_generation: 'windows-filetime:5' },
    worker: { pid: 21, start_generation: 'windows-filetime:6' },
  };
  const result = (meta: unknown, kind = 'event.list') => ({
    exitCode: 0,
    stdout: JSON.stringify({ ok: true, result_kind: kind, data: { context_id: 'ctx-observed' }, meta }),
    stderr: '',
    duration_ms: 1,
  });
  parseGpuNativeResult(result({ process_identity: identity }));
  expect(observedGpuProcessIdentity('ctx-observed')).toEqual(identity);
  parseGpuNativeResult(result({ process_identity: { ...identity, worker: { pid: 22, start_generation: 'x' } } }));
  parseGpuNativeResult(result({}));
  expect(observedGpuProcessIdentity('ctx-observed')).toEqual(identity);
  // A tools operation reports the tools worker, which must not replace the replay worker.
  const tools = { ...identity, worker: { pid: 23, start_generation: 'windows-filetime:7' } };
  parseGpuNativeResult(result({ process_identity: tools }, 'artifact.diff_images'), undefined, undefined, true);
  expect(observedGpuProcessIdentity('ctx-observed')).toEqual(identity);
});
