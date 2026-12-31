import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@shared/errors/appError';
import { samePath } from '../platform/paths';
import { appPathService } from './AppPathService';

/**
 * GPU Tool's content-addressed artifact store under the host intermediate root: every file sits at
 * `<root>/<h[0:2]>/<h[2:4]>/<h>`, where `h` is the SHA-256 of its bytes (`gpu_tool/utils/artifact_store.py`). Tool
 * results name these files, so agent file tools read one of them without approval: the name is a hash nobody can
 * guess, and the bytes are checked against it before use. The store is never a write target and is never listed or
 * searched, which would show other sessions' artifacts. A store moved by a `GPU_TOOL_*` override in the GPU settings
 * is not covered and reads there keep the ordinary approval.
 */
const HASH = /^[0-9a-f]{64}$/;
const CHUNK_BYTES = 1 << 16;

/** Files whose bytes already matched their name, keyed by path with the size and mtime that were checked. */
const verified = new Map<string, string>();

export function gpuArtifactStoreRoot(): string {
  return path.join(appPathService.getUserResourcePaths().gpuIntermediateRoot, 'artifacts');
}

function realOrResolved(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** The content hash a path names when it is exactly one file of the store, else null. */
export function gpuArtifactStoreHash(target: string): string | null {
  const resolved = path.resolve(target);
  const hash = path.basename(resolved);
  if (!HASH.test(hash)) return null;
  const inner = path.dirname(resolved);
  const outer = path.dirname(inner);
  if (path.basename(inner) !== hash.slice(2, 4) || path.basename(outer) !== hash.slice(0, 2)) return null;
  return samePath(realOrResolved(path.dirname(outer)), realOrResolved(gpuArtifactStoreRoot())) ? hash : null;
}

/** True for the store root and anything under it: never a write target. */
export function isInsideGpuArtifactStore(target: string): boolean {
  const root = realOrResolved(gpuArtifactStoreRoot());
  for (let current = realOrResolved(target); ; current = path.dirname(current)) {
    if (samePath(current, root)) return true;
    if (path.dirname(current) === current) return false;
  }
}

function sha256File(target: string): string {
  const digest = crypto.createHash('sha256');
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const fd = fs.openSync(target, 'r');
  try {
    for (let read = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null); read > 0;) {
      digest.update(buffer.subarray(0, read));
      read = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null);
    }
  } finally {
    fs.closeSync(fd);
  }
  return digest.digest('hex');
}

/** Store files are read only when their bytes still hash to their name; other paths pass through untouched. */
export function assertGpuArtifactStoreContent(target: string): void {
  const hash = gpuArtifactStoreHash(target);
  if (!hash) return;
  const stat = fs.statSync(target);
  const key = `${stat.size}:${stat.mtimeMs}`;
  const resolved = path.resolve(target);
  if (verified.get(resolved) === key) return;
  const actual = sha256File(resolved);
  if (actual !== hash) {
    throw new AppError(
      'ARTIFACT_HASH_MISMATCH',
      `GPU Tool artifact ${resolved} no longer matches its content hash (sha256 ${actual}); it is not read.`,
    );
  }
  verified.set(resolved, key);
}
