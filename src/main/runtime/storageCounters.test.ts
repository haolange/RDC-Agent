import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { currentHost } from '../platform/host';
import { writeFileAtomic, writeFileAtomicSync } from './atomicFile';
import { appendJsonl, appendJsonlDurable } from './jsonl';
import { storageCounters } from './storageCounters';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-storage-counters-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('counts blocking and async replacements, appends and their fsyncs separately', async () => {
  const before = storageCounters.snapshot();
  writeFileAtomicSync(path.join(root, 'a.json'), 'héllo');
  await writeFileAtomic(path.join(root, 'b.json'), new Uint8Array(10));
  appendJsonl(path.join(root, 'log.jsonl'), { n: 1 });
  appendJsonlDurable(path.join(root, 'log.jsonl'), { n: 2 });
  const after = storageCounters.snapshot();

  expect(after.sync.writes - before.sync.writes).toBe(1);
  expect(after.sync.bytes - before.sync.bytes).toBe(Buffer.byteLength('héllo'));
  expect(after.sync.fsyncs - before.sync.fsyncs).toBe(1);
  expect(after.async.writes - before.async.writes).toBe(1);
  expect(after.async.bytes - before.async.bytes).toBe(10);
  expect(after.appends.writes - before.appends.writes).toBe(2);
  expect(after.appends.bytes - before.appends.bytes).toBe('{"n":1}\n'.length * 2);
  expect(after.appends.fsyncs - before.appends.fsyncs).toBe(1);
  expect(after.directorySyncs - before.directorySyncs).toBe(currentHost().isWindows ? 0 : 2);
});
