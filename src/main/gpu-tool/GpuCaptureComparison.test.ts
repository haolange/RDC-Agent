import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearGpuContextLeases, getGpuContextLease, setGpuRuntimeContextForSession } from './GpuRuntimeContextRegistry';
import { compareWithOwnedReplay } from './GpuCaptureComparison';
import { freezeGpuTurnBinding } from './GpuTurnBindings';

const native = vi.hoisted(() => ({ executeCLI: vi.fn() }));
vi.mock('./GpuCliInvokerService', () => ({ gpuCliInvokerService: native }));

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
const scope = { sessionId: 'session', projectId: 'project' };

/** The context state of GPU Tool's daemon: opening a replay makes it current, closing it leaves the other. */
function daemon() {
  const state = {
    current: 'live',
    eventId: 42,
    replacements: [] as Array<{ replacement_id: string }>,
    sessions: new Map([['live', 'live-file']]),
    files: new Set(['live-file']),
    calls: [] as string[],
    on: {} as Partial<Record<string, () => void>>,
  };
  native.executeCLI.mockImplementation(async (_command: string, argv: string[]) => {
    const [operation, , json] = argv as [string, string, string];
    const args = JSON.parse(json) as Record<string, string>;
    state.calls.push(operation);
    state.on[operation]?.();
    let data: Record<string, unknown> = {};
    if (operation === 'capture.open_file') {
      state.files.add('other-file');
      data = { capture_file_id: 'other-file' };
    } else if (operation === 'capture.open_replay') {
      state.sessions.set('other', args.capture_file_id!);
      state.current = 'other';
      data = { session_id: 'other', capture_file_id: args.capture_file_id };
    } else if (operation === 'capture.close_replay') {
      state.sessions.delete(args.session_id!);
      state.current = 'live';
    } else if (operation === 'capture.close_file') state.files.delete(args.capture_file_id!);
    else if (operation === 'session.select_session') state.current = args.session_id!;
    else if (operation === 'graph.diff_captures') data = { identical: false, ...args };
    const sessions = [...state.sessions].map(([session_id, capture_file_id]) => ({
      session_id,
      capture_file_id,
      shader_replacements: state.replacements,
    }));
    if (operation === 'session.get_context')
      data = {
        context_id: 'context',
        current_session_id: state.current,
        runtime: {
          session_id: state.current,
          capture_file_id: state.sessions.get(state.current),
          active_event_id: state.eventId,
        },
        sessions,
      };
    if (operation === 'session.list_sessions') data = { sessions };
    const body = { ok: true, result_kind: operation, meta: { process_identity: processIdentity }, data };
    return { exitCode: 0, stdout: JSON.stringify(body), stderr: '', duration_ms: 1 };
  });
  return state;
}

function compare(backend: 'local' | 'remote' = 'local', signal?: AbortSignal) {
  const lease = setGpuRuntimeContextForSession(
    scope.sessionId,
    {
      contextId: 'context',
      runtimeOwner: 'owner',
      ownerLeaseId: 'lease',
      captureFileId: 'live-file',
      replaySessionId: 'live',
      backend,
      updatedAt: 1,
    },
    { projectId: scope.projectId },
  )!;
  return compareWithOwnedReplay({
    scope,
    binding: freezeGpuTurnBinding(cli, [], lease),
    otherFilePath: '/captures/other.rdc',
    args: { limit: 5 },
    signal,
  });
}

beforeEach(() => {
  native.executeCLI.mockReset();
});
afterEach(clearGpuContextLeases);

const closedAgain = (state: ReturnType<typeof daemon>) => {
  expect([...state.sessions.keys()]).toEqual(['live']);
  expect([...state.files]).toEqual(['live-file']);
  expect(state.current).toBe('live');
  expect(getGpuContextLease(scope.sessionId)?.quarantineReason).toBeFalsy();
};

describe('comparison beside the owning replay', () => {
  it('diffs with the owning replay on the left and closes the other capture again', async () => {
    const state = daemon();
    await expect(compare()).resolves.toMatchObject({ session_id: 'live', other_session_id: 'other', limit: 5 });
    closedAgain(state);
  });

  it.each(['capture.open_replay', 'graph.diff_captures'])('closes the other capture when %s fails', async (step) => {
    const state = daemon();
    state.on[step] = () => {
      throw new Error('native failed');
    };
    await expect(compare()).rejects.toThrow('native failed');
    closedAgain(state);
  });

  it('closes a replay that a cancelled open still created', async () => {
    const state = daemon();
    const abort = new AbortController();
    state.on['capture.open_replay'] = () => {
      state.sessions.set('other', 'other-file');
      state.current = 'other';
      abort.abort();
      throw new Error('cancelled');
    };
    await expect(compare('local', abort.signal)).rejects.toThrow();
    expect(state.calls).not.toContain('graph.diff_captures');
    closedAgain(state);
  });

  it('opens nothing on a device replay or while a replacement is active', async () => {
    const state = daemon();
    await expect(compare('remote')).rejects.toThrow('GPU_COMPARE_REMOTE_UNSUPPORTED');
    state.replacements = [{ replacement_id: 'r' }];
    await expect(compare()).rejects.toThrow('GPU_COMPARE_REPLACEMENTS_ACTIVE');
    expect(state.calls).toEqual(['session.get_context']);
  });

  it.each([
    ['the event moved', (state: ReturnType<typeof daemon>) => void (state.eventId = 7)],
    [
      'the other replay will not close',
      (state: ReturnType<typeof daemon>) =>
        void (state.on['capture.close_replay'] = () => {
          throw new Error('close failed');
        }),
    ],
  ])('quarantines the replay when %s', async (_name, break_) => {
    const state = daemon();
    state.on['graph.diff_captures'] = () => break_(state);
    await expect(compare()).rejects.toThrow('GPU_COMPARE_STATE_UNVERIFIED');
    expect(getGpuContextLease(scope.sessionId)?.quarantineReason).toBeTruthy();
  });
});
