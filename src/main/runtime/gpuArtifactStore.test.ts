import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appPathService } from './AppPathService';
import { assertFileReadBoundary, assertFileWriteBoundary, fileOperationBoundary } from './FileOperationBoundary';
import { gpuArtifactStoreHash, gpuArtifactStoreRoot } from './gpuArtifactStore';
import { safeResolvePath } from './toolFiles';

let root: string;
let workspace: string;

async function storeFile(content: string, name?: string): Promise<string> {
  const hash = name ?? crypto.createHash('sha256').update(content).digest('hex');
  const file = path.join(gpuArtifactStoreRoot(), hash.slice(0, 2), hash.slice(2, 4), hash);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'gpu-artifact-store-'));
  workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  vi.spyOn(appPathService, 'getUserResourcePaths').mockReturnValue({
    ...appPathService.getUserResourcePaths(),
    gpuIntermediateRoot: path.join(root, 'gpu-tool-intermediate'),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('GPU Tool artifact store', () => {
  it('reads a named store file outside the workspace once its bytes match its name', async () => {
    const file = await storeFile('OpFAdd %493');
    expect(gpuArtifactStoreHash(file)).toBe(path.basename(file));
    const resolved = safeResolvePath(file, workspace);
    expect(() => assertFileReadBoundary(resolved)).not.toThrow();
  });

  it('refuses a store file whose bytes no longer hash to its name', async () => {
    const file = await storeFile('tampered', 'a'.repeat(64));
    expect(() => assertFileReadBoundary(safeResolvePath(file, workspace))).toThrow(/^ARTIFACT_HASH_MISMATCH: /u);
  });

  it('never lists the store or treats a non-store layout as a store file', async () => {
    const file = await storeFile('payload');
    for (const target of [gpuArtifactStoreRoot(), path.dirname(file), `${file}.tmp`]) {
      expect(gpuArtifactStoreHash(target)).toBeNull();
      expect(() => safeResolvePath(target, workspace)).toThrow(/超出 workspace/u);
    }
    const misplaced = path.join(gpuArtifactStoreRoot(), 'ff', 'ff', path.basename(file));
    expect(gpuArtifactStoreHash(misplaced)).toBeNull();
  });

  it('is never a write target', async () => {
    const file = await storeFile('payload');
    expect(fileOperationBoundary(file)).toMatchObject({ readOnly: true, protected: false });
    expect(() => assertFileWriteBoundary(path.join(path.dirname(file), 'new.txt'))).toThrow(/^FILE_WRITE_PROTECTED: /u);
  });
});
