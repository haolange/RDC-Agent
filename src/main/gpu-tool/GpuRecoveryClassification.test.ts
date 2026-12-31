import { expect, it } from 'vitest';
import { liveContextStatus, stuckContextStatus } from '../testing/gpuContextStatusFixture';
import { classifyRecovery, GPU_RECOVERY_ATTEMPT_LIMIT } from './GpuRecoveryClassification';
import type { GpuContextStatus } from './GpuContextStatus';

const verified = {
  status: 'available' as const,
  daemon: { pid: 10, start_generation: 'windows-filetime:1' },
  worker: { pid: 11, start_generation: 'windows-filetime:2' },
};
const classify = (status: GpuContextStatus, extra: Partial<Parameters<typeof classifyRecovery>[0]> = {}) =>
  classifyRecovery({
    verified,
    replaySessionId: 'replay',
    verifiedCaptureFileId: 'file',
    status,
    deviceActionPending: false,
    budget: null,
    processesExited: false,
    ownsDaemon: false,
    ...extra,
  });

/** Worker 11 exited under the watchdog and a later request started worker 12, which never served the replay. */
function replacedStatus(): GpuContextStatus {
  const status = stuckContextStatus();
  return {
    ...status,
    workers: {
      ...status.workers,
      renderdoc: { ...status.workers.renderdoc, state: 'alive', pid: 12, start_generation: 'windows-filetime:3' },
    },
    worker_lifecycle: [
      ...status.worker_lifecycle,
      { event: 'started', worker: 'renderdoc', pid: 12, start_generation: 'windows-filetime:3', at_ms: 3 },
    ],
  };
}

it('keeps a live replay on the verified daemon and worker', () => {
  expect(classify(liveContextStatus())).toEqual({ decision: 'keep', reason: 'verified-processes-live' });
});

it('reads only the replay worker: a tools worker exit neither loses nor explains a replay', () => {
  const tools = { worker: 'tools' as const, pid: 30, start_generation: 'windows-filetime:9' };
  const live = liveContextStatus();
  live.worker_lifecycle.push(
    { event: 'started', ...tools, at_ms: 3 },
    { event: 'exited', ...tools, at_ms: 4, reason: 'worker_exited', code: 'worker_lost', exit_confirmed: true },
  );
  expect(classify(live)).toEqual({ decision: 'keep', reason: 'verified-processes-live' });
  // A tools worker started after the replay worker exited is not the replay worker's successor.
  const stuck = stuckContextStatus();
  stuck.worker_lifecycle.push({ event: 'started', ...tools, at_ms: 3 });
  expect(classify(stuck)).toMatchObject({ decision: 'rebuild', lost: { workers: [{ pid: 11 }] } });
});

it('rebuilds when every worker change is explained by a confirmed exit of the verified worker', () => {
  const lost = {
    workers: [
      {
        pid: 11,
        start_generation: 'windows-filetime:2',
        reason: 'no_progress',
        traceId: 'trace',
        requestId: 'gpu-agent-1',
        stackLogPath: '/state/worker_renderdoc_ctx.log',
      },
    ],
  };
  expect(classify(stuckContextStatus())).toEqual({ decision: 'rebuild', reason: 'worker-exited', lost });
  expect(classify(replacedStatus())).toEqual({ decision: 'rebuild', reason: 'worker-exited', lost });
  // The session's own worker_exit explains the last hop even after the bounded lifecycle dropped its entry.
  expect(classify({ ...stuckContextStatus(), worker_lifecycle: [] })).toMatchObject({ decision: 'rebuild' });
});

it('reopens an identifiably fatal controller on the current capture with its original worker still alive', () => {
  const status = liveContextStatus();
  const session = status.sessions[0]!;
  session.recovery = { ...session.recovery, status: 'requires_restart', requires_restart: true };
  expect(classify(status, { faultCode: 'replay_fatal_error' })).toEqual({
    decision: 'rebuild',
    reason: 'replay-requires-restart',
    lost: { workers: [] },
  });
  expect(classify(status, { faultCode: 'replay_health_unavailable' }).decision).toBe('quarantined');
  expect(classify({ ...status, current_capture_file_id: 'other' }, { faultCode: 'replay_fatal_error' }).decision).toBe(
    'quarantined',
  );
});

it('quarantines a worker change without an exit receipt of exactly the verified worker', () => {
  const unexplained = { decision: 'quarantined', code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED' };
  const noReceipt = replacedStatus();
  noReceipt.worker_lifecycle = noReceipt.worker_lifecycle.filter((entry) => entry.event === 'started');
  noReceipt.sessions[0]!.recovery.worker_exit = null;
  expect(classify(noReceipt)).toMatchObject(unexplained);
  const unconfirmed = stuckContextStatus();
  unconfirmed.worker_lifecycle[1]!.exit_confirmed = false;
  unconfirmed.sessions[0]!.recovery.worker_exit = null;
  expect(classify(unconfirmed)).toMatchObject(unexplained);
  const reused = { ...verified, worker: { pid: 11, start_generation: 'windows-filetime:9' } };
  expect(classify(stuckContextStatus(), { verified: reused })).toMatchObject(unexplained);
  const daemon = stuckContextStatus();
  daemon.daemon = { ...daemon.daemon, pid: 30, start_generation: 'windows-filetime:7' };
  expect(classify(daemon)).toMatchObject(unexplained);
  expect(classify({ ...stuckContextStatus(), source: 'state_files' })).toMatchObject(unexplained);
  // The verified worker still runs, yet the replay needs a restart nobody's exit explains.
  const restart = liveContextStatus();
  restart.sessions[0]!.recovery = {
    ...restart.sessions[0]!.recovery,
    status: 'requires_restart',
    requires_restart: true,
  };
  restart.sessions[0]!.is_live = false;
  expect(classify(restart)).toMatchObject(unexplained);
});

it('rebuilds after a silent daemon only when its processes exited or this application can stop it', () => {
  const silent: GpuContextStatus = { ...liveContextStatus(), source: 'state_files' };
  expect(classify(silent)).toMatchObject({ decision: 'quarantined', code: 'GPU_RECOVERY_PROCESS_UNEXPLAINED' });
  expect(classify(silent, { processesExited: true })).toEqual({
    decision: 'rebuild',
    reason: 'daemon-exited',
    lost: { workers: [] },
  });
  expect(classify(silent, { ownsDaemon: true })).toMatchObject({ decision: 'rebuild', reason: 'daemon-stopped' });
  // A different daemon answering is never stopped on ownership alone.
  const replaced = liveContextStatus();
  const other: GpuContextStatus = { ...replaced, daemon: { ...replaced.daemon, pid: 77 } };
  expect(classify(other, { ownsDaemon: true })).toMatchObject({ decision: 'quarantined' });
  expect(classify(other, { processesExited: true })).toMatchObject({ reason: 'daemon-exited' });
});

it('stops before reading the chain when the attempt budget is spent or a device action is pending', () => {
  expect(
    classify(stuckContextStatus(), {
      budget: { attempts: GPU_RECOVERY_ATTEMPT_LIMIT, limit: GPU_RECOVERY_ATTEMPT_LIMIT },
    }),
  ).toMatchObject({ decision: 'quarantined', code: 'GPU_RECOVERY_BUDGET_EXHAUSTED' });
  expect(classify(stuckContextStatus(), { budget: { attempts: 1, limit: 2 } })).toMatchObject({ decision: 'rebuild' });
  expect(classify(stuckContextStatus(), { deviceActionPending: true })).toMatchObject({
    decision: 'quarantined',
    code: 'GPU_DEVICE_ACTION_UNCONFIRMED',
  });
});
