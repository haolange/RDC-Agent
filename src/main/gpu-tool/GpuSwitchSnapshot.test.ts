import { afterEach, expect, it } from 'vitest';
import { clearGpuContextLeases, setGpuRuntimeContextForSession } from './GpuRuntimeContextRegistry';
import { freezeGpuTurnBinding } from './GpuTurnBindings';
import { readGpuSwitchSnapshot } from './GpuSwitchSnapshot';

const processIdentity = {
  status: 'available' as const,
  daemon: { pid: 10, start_generation: 'windows-filetime:1' },
  worker: { pid: 11, start_generation: 'windows-filetime:2' },
};
const cli = {
  enabled: true,
  command: 'gpu',
  argsPrefix: [],
  workingDirectory: '',
  env: {},
  noProgressTimeoutMs: 300_000,
};
afterEach(clearGpuContextLeases);

it('binds the native snapshot to the owning lease, capture, event and actual process identities', async () => {
  const lease = setGpuRuntimeContextForSession(
    'session',
    {
      contextId: 'context',
      runtimeOwner: 'owner',
      ownerLeaseId: 'lease',
      captureFileId: 'capture',
      replaySessionId: 'replay',
      backend: 'local',
      updatedAt: 1,
    },
    { projectId: 'project' },
  )!;
  const binding = freezeGpuTurnBinding(cli, [], lease);
  const payload = {
    ok: true,
    result_kind: 'session.get_context',
    meta: { process_identity: processIdentity },
    data: {
      context_id: 'context',
      current_session_id: 'replay',
      process_identity: processIdentity,
      runtime: { session_id: 'replay', capture_file_id: 'capture', active_event_id: 42 },
      sessions: [{ session_id: 'replay', capture_file_id: 'capture', shader_replacements: [] }],
    },
  };
  const execute = async () => ({ exitCode: 0, stdout: JSON.stringify(payload), stderr: '', duration_ms: 1 });
  const input = { sessionId: 'session', projectId: 'project', binding, execute };
  expect(await readGpuSwitchSnapshot(input)).toMatchObject({
    contextId: 'context',
    leaseVersion: lease.version,
    captureFileId: 'capture',
    replaySessionId: 'replay',
    eventId: 42,
    replacementCount: 0,
    processIdentity,
  });
  payload.data.sessions[0].capture_file_id = 'other';
  await expect(readGpuSwitchSnapshot(input)).rejects.toThrow('GPU_SWITCH_IDENTITY_INVALID');
  payload.data.sessions[0].capture_file_id = 'capture';
  payload.data.process_identity = { ...processIdentity, worker: { ...processIdentity.worker, pid: 12 } };
  await expect(readGpuSwitchSnapshot(input)).rejects.toThrow('GPU_SWITCH_PROCESS_CHANGED');
  setGpuRuntimeContextForSession(
    'session',
    { ...lease.runtimeContext, replaySessionId: 'replacement' },
    { projectId: 'project' },
  );
  await expect(readGpuSwitchSnapshot(input)).rejects.toThrow('GPU_SWITCH_BINDING_CHANGED');
});
