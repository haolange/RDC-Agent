import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ runRoot: '' }));
vi.mock('../sessions/store/sessionStores', async () => {
  const fsSync = await import('node:fs');
  return {
    sessionRecordStore: { getRunPath: () => fixture.runRoot },
    storageIo: {
      writeJsonAtomic: (filePath: string, data: unknown) =>
        fsSync.writeFileSync(filePath, JSON.stringify(data, null, 2)),
    },
  };
});
import { artifactStore } from './ArtifactStore';

afterEach(() => {
  if (fixture.runRoot) fs.rmSync(fixture.runRoot, { recursive: true, force: true });
});

it('reports a damaged artifact store instead of replacing it with an empty one', () => {
  fixture.runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-artifact-store-'));
  expect(artifactStore.list('session', 'run')).toEqual([]);
  fs.writeFileSync(
    path.join(fixture.runRoot, 'artifact_store.json'),
    JSON.stringify({
      runId: 'run',
      sessionId: 'session',
      artifacts: [{ artifactId: 'a' }],
      updatedAt: 'now',
    }),
  );
  expect(() => artifactStore.list('session', 'run')).toThrow(expect.objectContaining({ code: 'STORAGE_CORRUPT' }));
});

it('records sha256 and rejects symbolic-link artifact targets', () => {
  fixture.runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-artifact-store-'));
  const target = path.join(fixture.runRoot, 'artifacts', 'out.txt');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'hello');
  const registered = artifactStore.register('session', 'run', {
    artifactId: 'art-1',
    runId: 'run',
    sessionId: 'session',
    kind: 'note',
    title: 'out.txt',
    filePath: target,
    mimeType: 'text/plain',
    sizeBytes: 5,
    evidenceIds: [],
    metadata: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  expect(registered.sha256).toMatch(/^[0-9a-f]{64}$/);
  const linkPath = path.join(fixture.runRoot, 'artifacts', 'link.txt');
  try {
    fs.symlinkSync(target, linkPath);
  } catch {
    return;
  }
  expect(() =>
    artifactStore.register('session', 'run', {
      ...registered,
      artifactId: 'art-link',
      filePath: linkPath,
    }),
  ).toThrow(/symbolic link/);
});
