import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionArtifactError } from '../sessions/artifacts/sessionArtifactContract';
import { InvestigationError } from '../investigation/investigationErrors';
import { listInvestigationArtifacts } from '../agent-trace/rightRailInvestigationArtifacts';
import { IpcValidationError } from './validation/IpcPayloadGuard';
import { registerInvestigationHandlers } from './investigationHandlers';

const { handle, readRecord, readSession, showSaveDialog, buildDeveloperReport, readChatSurface } = vi.hoisted(() => ({
  handle: vi.fn(),
  readRecord: vi.fn(),
  readSession: vi.fn(),
  showSaveDialog: vi.fn(),
  buildDeveloperReport: vi.fn(),
  readChatSurface: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle },
  dialog: { showSaveDialog },
}));
vi.mock('../reports/developerReport/buildDeveloperReport', () => ({ buildDeveloperReport }));
vi.mock('../investigation/surface/chatSurface', () => ({ readChatSurface }));
vi.mock('../window/nativeI18n', () => ({ nativeMessage: (key: string) => key }));
vi.mock('../settings/settings-core/SettingsService', () => ({
  settingsService: { snapshot: () => ({ user: { appearance: { language: 'en' } } }) },
}));
vi.mock('../investigation/InvestigationArtifactService', () => ({
  investigationArtifactService: {
    snapshot: async (sessionId: string) => ({
      sessionId,
      record: (artifactId: string, expectedHash: string) => readRecord(sessionId, artifactId, expectedHash),
    }),
  },
}));
vi.mock('../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession },
}));
vi.mock('../agent-trace/rightRailInvestigationArtifacts', () => ({
  listInvestigationArtifacts: vi.fn(async () => ({ rows: [], totalCount: 0, storeDegraded: false })),
}));

const HASH = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_HASH = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function invoke(
  state: { currentSessionId: string | null; currentProjectId: string | null },
  args: unknown[],
  channel = 'investigation:read',
) {
  registerInvestigationHandlers({
    state: { currentSessionId: state.currentSessionId, currentProjectId: state.currentProjectId, currentRunId: null },
  } as never);
  const registration = handle.mock.calls.find((call) => call[0] === channel);
  if (!registration) throw new Error('handler not registered');
  return (registration[1] as (...raw: unknown[]) => Promise<unknown>)({}, ...args);
}

describe('investigation:read', () => {
  beforeEach(() => {
    handle.mockReset();
    readRecord.mockReset();
    readSession.mockReset();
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
});

describe('investigation:readSurface', () => {
  const link = `session://surfaces/${'a'.repeat(16)}.json#${HASH}`;
  beforeEach(() => {
    handle.mockReset();
    readChatSurface.mockReset();
    readSession.mockReturnValue({ sessionId: 'session-current', projectId: 'project-current' });
  });

  it('denies a session that is not current and does not read', async () => {
    const result = await invoke(
      { currentSessionId: 'session-current', currentProjectId: 'project-current' },
      [{ sessionId: 'session-other', link }],
      'investigation:readSurface',
    );
    expect(result).toMatchObject({ ok: false, status: 'error', errorCode: 'INVESTIGATION_SESSION_DENIED' });
    expect(readChatSurface).not.toHaveBeenCalled();
  });

  it('answers a surface that no longer reads as a failure, not a throw', async () => {
    readChatSurface.mockImplementation(() => {
      throw new SessionArtifactError('ARTIFACT_NOT_FOUND', 'gone');
    });
    const result = await invoke(
      { currentSessionId: 'session-current', currentProjectId: 'project-current' },
      [{ sessionId: 'session-current', link }],
      'investigation:readSurface',
    );
    expect(result).toMatchObject({ ok: false, status: 'error', errorCode: 'ARTIFACT_NOT_FOUND' });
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
  it('passes only an authorized fixed-size cursor request to main selection', async () => {
    const cursor = { createdAt: '2026-01-01T00:00:00.000Z', artifactId: 'invart-1' };
    expect(await run({ ...scope, cursor })).toEqual({ rows: [], totalCount: 0, storeDegraded: false });
    expect(listInvestigationArtifacts).toHaveBeenLastCalledWith(scope.sessionId, cursor);
  });
  it.each([
    { ...scope, sessionId: 'other' },
    { ...scope, projectId: 'other' },
  ])('rejects foreign scope before listing', async (request) => {
    vi.mocked(listInvestigationArtifacts).mockClear();
    await expect(run(request)).rejects.toThrow('INVESTIGATION_SESSION_DENIED');
    expect(listInvestigationArtifacts).not.toHaveBeenCalled();
  });
  it.each([
    { ...scope, limit: 999 },
    { ...scope, cursor: { createdAt: 'bad', artifactId: '../x' } },
  ])('rejects malformed or adjustable paging', async (request) => {
    await expect(run(request)).rejects.toThrow(IpcValidationError);
  });
});

describe('investigation:exportDeveloperReport', () => {
  const current = { currentSessionId: 'session-current', currentProjectId: 'project-current' };
  const request = { sessionId: 'session-current', artifactId: 'invart-1', expectedHash: HASH };
  const exportReport = (args: unknown[]) => invoke(current, args, 'investigation:exportDeveloperReport');

  beforeEach(() => {
    handle.mockReset();
    showSaveDialog.mockReset();
    buildDeveloperReport.mockReset();
    readSession.mockReturnValue({ sessionId: 'session-current', projectId: 'project-current' });
    buildDeveloperReport.mockResolvedValue({ title: 'Shadow: cost', zip: new Uint8Array([80, 75, 5, 6]) });
  });

  it('writes the zip where the person picks in the dialog, and nothing when they decline', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rdc-dev-report-'));
    try {
      const target = path.join(directory, 'report.zip');
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target });
      await expect(exportReport([request])).resolves.toEqual({ path: target });
      expect(showSaveDialog.mock.calls[0]![0]).toMatchObject({ defaultPath: 'Shadow- cost.zip' });
      expect([...readFileSync(target)]).toEqual([80, 75, 5, 6]);

      rmSync(target);
      showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' });
      await expect(exportReport([request])).resolves.toBeNull();
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a session that is not current before building anything or asking for a path', async () => {
    await expect(exportReport([{ ...request, sessionId: 'session-other' }])).rejects.toMatchObject({
      code: 'INVESTIGATION_SESSION_DENIED',
    });
    expect(buildDeveloperReport).not.toHaveBeenCalled();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });
});
