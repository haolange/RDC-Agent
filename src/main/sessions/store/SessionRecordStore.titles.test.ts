import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { StorageIo } from '../../runtime/StorageIo';
import { SessionRecordStore, type SessionRecordHost } from './SessionRecordStore';
import type { ProjectRecord } from '@shared/types/session';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-session-titles-'));
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function createStore(): { store: SessionRecordStore; io: StorageIo } {
  const project = { projectId: 'project', lastSessionId: null } as unknown as ProjectRecord;
  const sessionsRoot = path.join(root, 'sessions');
  const io = new StorageIo();
  const projects = {
    getProjectById: (id: string) => (id === 'project' ? project : null),
    listProjects: () => [project],
    ensureProjectSessionsRoot: () => {
      fs.mkdirSync(sessionsRoot, { recursive: true });
      return sessionsRoot;
    },
    touchProject: vi.fn(),
    readSelection: () => ({ projectId: 'project', sessionId: null }),
    writeSelection: vi.fn(),
    getCurrentProjectId: () => 'project',
    setCurrentProjectId: vi.fn(),
    setCurrentSessionId: vi.fn(),
  } as unknown as SessionRecordHost['projects'];
  return { store: new SessionRecordStore({ io, projects }), io };
}

it('reads one session file while its project titles are in order and renumbers them after a change', async () => {
  const { store, io } = createStore();
  const first = store.createSession('project');
  const second = store.createSession('project');
  const third = store.createSession('project');
  expect(store.listSessions('project').map((session) => session.title)).toEqual([
    'new session 2',
    'new session 1',
    'new session 0',
  ]);
  const reads = vi.spyOn(io, 'readJson');
  expect(store.readSessionRecord(second.sessionId)?.title).toBe('new session 1');
  expect(reads).toHaveBeenCalledTimes(1);

  // A retitle back to an automatic title takes its place in creation order again.
  store.updateSession(first.sessionId, { title: 'Session 2026-01-01 10:00' });
  expect(store.readSessionRecord(first.sessionId)?.title).toBe('new session 0');
  await store.removeSession(first.sessionId);
  reads.mockClear();
  expect(store.readSessionRecord(third.sessionId)?.title).toBe('new session 1');
  expect(reads).toHaveBeenCalledTimes(2);
  reads.mockClear();
  expect(store.readSessionRecord(second.sessionId)?.title).toBe('new session 0');
  expect(reads).toHaveBeenCalledTimes(1);
});
