import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ sessionPath: '' }));
vi.mock('../../sessions/store/sessionStores', () => ({
  sessionRecordStore: { readSession: () => ({ sessionPath: fixture.sessionPath }) },
}));
import { traceStateStore } from './TraceStateStore';

afterEach(() => {
  if (fixture.sessionPath) fs.rmSync(fixture.sessionPath, { recursive: true, force: true });
});

it('reports a damaged request tree instead of replacing it with an empty one', () => {
  fixture.sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-trace-state-'));
  expect(traceStateStore.read('session').userRequests).toEqual([]);
  traceStateStore.ensureRunRequest({ sessionId: 'session', runId: 'run', prompt: 'Inspect', traceLaneId: 'lane' });
  const file = path.join(fixture.sessionPath, 'agentic-trace-state.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), userRequests: 'none' }));
  expect(() => traceStateStore.read('session')).toThrow(expect.objectContaining({ code: 'STORAGE_CORRUPT' }));
});

it('preserves persisted updatedAt across cold and cached reads and keeps empty reads deterministic', () => {
  fixture.sessionPath = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-trace-state-'));
  const emptyFirst = traceStateStore.read('empty-session');
  const emptySecond = traceStateStore.read('empty-session');
  expect(emptyFirst.updatedAt).toBe(emptySecond.updatedAt);

  const written = traceStateStore.ensureRunRequest({
    sessionId: 'session',
    runId: 'run-1',
    prompt: 'Inspect',
    traceLaneId: 'lane-1',
  });
  const cachedRead = traceStateStore.read('session');
  traceStateStore.clear('session');
  const diskRead = traceStateStore.read('session');

  expect(cachedRead.updatedAt).toBe(written.updatedAt);
  expect(diskRead.updatedAt).toBe(written.updatedAt);
});
