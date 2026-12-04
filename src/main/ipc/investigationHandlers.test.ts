import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { InvestigationError } from '../investigation/investigationErrors';
import { listInvestigationArtifacts } from '../agent-trace/rightRailInvestigationArtifacts';
import { IpcValidationError } from './validation/IpcPayloadGuard';
import { registerInvestigationHandlers } from './investigationHandlers';

const { handle, readRecord, readSession, createLookup } = vi.hoisted(() => ({
  handle: vi.fn(),
  readRecord: vi.fn(),
  readSession: vi.fn(),
  createLookup: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle },
}));
vi.mock('../investigation/InvestigationArtifactService', () => ({
  investigationArtifactService: { readRecord, createLookup },
}));
vi.mock('../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession },
}));
vi.mock('../agent-trace/rightRailInvestigationArtifacts', () => ({
  listInvestigationArtifacts: vi.fn(() => ({ rows: [], totalCount: 0, storeDegraded: false })),
}));

const HASH = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_HASH = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function invoke(state: { currentSessionId: string | null; currentProjectId: string | null }, args: unknown[]) {
  registerInvestigationHandlers({
    state: { currentSessionId: state.currentSessionId, currentProjectId: state.currentProjectId, currentRunId: null },
  } as never);
  const registration = handle.mock.calls.find((call) => call[0] === 'investigation:read');
  if (!registration) throw new Error('handler not registered');
  return (registration[1] as (...raw: unknown[]) => Promise<unknown>)({}, ...args);
}

describe('investigation:read', () => {
  beforeEach(() => {
    handle.mockReset();
    readRecord.mockReset();
    readSession.mockReset();
    createLookup.mockReset();
    readSession.mockReturnValue({ sessionId: 'session-current', projectId: 'project-current' });
  });

  it('denies a session that is not current and does not read', async () => {
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-other', artifactId: 'invart-1', expectedHash: HASH },
    ]);
    expect(result).toMatchObject({
      ok: false,
      status: 'error',
      errorCode: 'INVESTIGATION_SESSION_DENIED',
    });
    expect(readRecord).not.toHaveBeenCalled();
  });

  it('denies a session that is not owned by the active project', async () => {
    readSession.mockReturnValue({ sessionId: 'session-current', projectId: 'project-other' });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH },
    ]);
    expect(result).toMatchObject({
      ok: false,
      status: 'error',
      errorCode: 'INVESTIGATION_SESSION_DENIED',
    });
    expect(readRecord).not.toHaveBeenCalled();
  });

  it('returns hash-mismatch when expectedHash drifts', async () => {
    readRecord.mockImplementation(() => {
      throw new InvestigationError('INVESTIGATION_HASH_MISMATCH', 'expectedHash does not match content');
    });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: OTHER_HASH },
    ]);
    expect(result).toMatchObject({
      ok: false,
      status: 'hash-mismatch',
      errorCode: 'INVESTIGATION_HASH_MISMATCH',
    });
    expect(readRecord).toHaveBeenCalledWith('session-current', 'invart-1', OTHER_HASH);
  });

  it('returns degraded when the investigation store is corrupt', async () => {
    readRecord.mockImplementation(() => {
      throw new InvestigationError('INVESTIGATION_INDEX_CORRUPT', 'index is not JSON');
    });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH },
    ]);
    expect(result).toMatchObject({
      ok: false,
      status: 'degraded',
      errorCode: 'INVESTIGATION_INDEX_CORRUPT',
    });
  });

  it('fail-closes when the record exceeds max-bytes', async () => {
    readRecord.mockImplementation(() => {
      throw new SessionArtifactError('ARTIFACT_TOO_LARGE', '2097153 bytes exceeds 2097152 bytes.');
    });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH },
    ]);
    expect(result).toMatchObject({
      ok: false,
      status: 'error',
      errorCode: 'ARTIFACT_TOO_LARGE',
    });
  });

  it('rejects URI and absolute path payloads without calling readRecord', async () => {
    const cases = [
      { sessionId: 'session-current', artifactId: 'session://investigation/records/a.json', expectedHash: HASH },
      { sessionId: 'session-current', artifactId: 'D:\\records\\a.json', expectedHash: HASH },
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH, path: 'D:/escape.json' },
      { sessionId: 'session-current', artifactId: 'file:record', expectedHash: HASH },
      { sessionId: 'session-current', artifactId: 'http:record', expectedHash: HASH },
      { sessionId: 'session-current', artifactId: 'D:record', expectedHash: HASH },
      { sessionId: 'file:record', artifactId: 'invart-1', expectedHash: HASH },
      { sessionId: 'http:record', artifactId: 'invart-1', expectedHash: HASH },
      { sessionId: 'D:record', artifactId: 'invart-1', expectedHash: HASH },
    ];
    for (const payload of cases) {
      await expect(
        invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [payload]),
      ).rejects.toBeInstanceOf(IpcValidationError);
    }
    expect(readRecord).not.toHaveBeenCalled();
  });

  it('returns the record for the active project and session', async () => {
    readRecord.mockReturnValue({
      manifest: { artifactId: 'invart-1', status: 'ready', title: 'World' },
      record: { worldStateId: 'ws-1' },
      contentHash: HASH,
      contentUri: 'session://investigation/records/invart-1.json',
    });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH },
    ]);
    expect(result).toEqual({
      ok: true,
      status: 'ready',
      manifest: { artifactId: 'invart-1', status: 'ready', title: 'World' },
      record: { worldStateId: 'ws-1' },
      contentHash: HASH,
    });
    expect(readRecord).toHaveBeenCalledTimes(1);
    expect(readRecord).toHaveBeenCalledWith('session-current', 'invart-1', HASH);
  });

  it("resolves a report's claims and experiments, counting the records that no longer resolve or verify", async () => {
    const claim = { claimId: 'cl-1', statement: 'Shadow pass writes depth' };
    const experiment = { experimentId: 'ex-1', changedVariables: ['depth bias'] };
    readRecord.mockReturnValue({
      manifest: { artifactId: 'rep-1', kind: 'report', status: 'ready', title: 'Report' },
      record: {
        title: 'Report',
        mission: 'analyzer',
        summary: 'Summary',
        claimIds: ['cl-1', 'cl-missing'],
        evidenceIds: [],
        experimentIds: ['ex-1', 'ex-unverifiable'],
      },
      contentHash: HASH,
      contentUri: 'session://investigation/records/rep-1.json',
    });
    createLookup.mockReturnValue({
      getClaim: (id: string) => (id === 'cl-1' ? claim : null),
      getExperiment: (id: string) => {
        if (id === 'ex-1') return experiment;
        throw new InvestigationError('INVESTIGATION_INVARIANT_VIOLATION', 'receipt no longer verifies');
      },
    });
    const result = await invoke({ currentSessionId: 'session-current', currentProjectId: 'project-current' }, [
      { sessionId: 'session-current', artifactId: 'rep-1', expectedHash: HASH },
    ]);
    expect(result).toMatchObject({
      ok: true,
      status: 'ready',
      resolvedReport: { claims: [claim], experiments: [experiment], missing: { claims: 1, experiments: 1 } },
    });
  });
});

describe('investigation:list ownership and payload', () => {
  const scope = { projectId: 'project-current', sessionId: 'session-current' };
  const run = (request: unknown) => {
    handle.mockReset();
    readSession.mockReturnValue({ projectId: scope.projectId });
    registerInvestigationHandlers({
      state: { currentSessionId: scope.sessionId, currentProjectId: scope.projectId },
    } as never);
    return handle.mock.calls.find((call) => call[0] === 'investigation:list')![1]({}, request);
  };
  it('passes only an authorized fixed-size cursor request to main selection', () => {
    const cursor = { createdAt: '2026-01-01T00:00:00.000Z', artifactId: 'invart-1' };
    expect(run({ ...scope, cursor })).toEqual({ rows: [], totalCount: 0, storeDegraded: false });
    expect(listInvestigationArtifacts).toHaveBeenLastCalledWith(scope.sessionId, cursor);
  });
  it.each([
    { ...scope, sessionId: 'other' },
    { ...scope, projectId: 'other' },
  ])('rejects foreign scope before listing', (request) => {
    vi.mocked(listInvestigationArtifacts).mockClear();
    expect(() => run(request)).toThrow('INVESTIGATION_SESSION_DENIED');
    expect(listInvestigationArtifacts).not.toHaveBeenCalled();
  });
  it.each([
    { ...scope, limit: 999 },
    { ...scope, cursor: { createdAt: 'bad', artifactId: '../x' } },
  ])('rejects malformed or adjustable paging', (request) => {
    expect(() => run(request)).toThrow(IpcValidationError);
  });
});
