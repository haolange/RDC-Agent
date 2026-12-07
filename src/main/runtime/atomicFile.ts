import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { AppError } from '@shared/errors/appError';
import { generateShortId } from '@shared/utils/id';
import { renameWithRetry, renameWithRetrySync, syncDirectory, syncDirectorySync } from '../platform/fileRename';
import { byteLengthOf, storageCounters } from './storageCounters';

/**
 * The two storage primitives every persisted file goes through (docs/contracts/failure-model.md).
 *
 * Writes: temp file beside the target → write → fsync → rename over the target → fsync the directory. A reader
 * sees the old bytes or the new bytes, never a mix, and a completed write survives power loss.
 *
 * Reads: a missing file is `null`. A file that exists but cannot be parsed or validated is damaged: the read throws
 * `STORAGE_CORRUPT`, and keeps doing so on every read until the owner writes the file again — it never turns into
 * an empty value. One copy of the damaged bytes is kept beside it (named by content hash) so a later write cannot
 * destroy the evidence. Persisted formats carry no version, so a file written in another format is damaged in this
 * sense too. An I/O failure is `STORAGE_UNREADABLE`, an availability failure that leaves the file as it is.
 */
export interface AtomicWriteOptions {
  /** File mode for a newly created file, for example 0o600 for credentials. */
  mode?: number;
  /**
   * Checked once the temp file is written and synced, before it replaces the target: an aborted write removes its
   * temp file, leaves the target as it was and throws the signal's reason.
   */
  signal?: AbortSignal;
}

export class StoredFileError extends AppError {
  constructor(
    code: 'STORAGE_CORRUPT' | 'STORAGE_UNREADABLE',
    readonly filePath: string,
    detail: string,
    cause: unknown,
  ) {
    super(code, `${filePath} ${detail}`, { cause, params: { file: path.basename(filePath) } });
  }
}

const temporaryPathFor = (filePath: string): string => `${filePath}.${process.pid}.${generateShortId()}.tmp`;

export function writeFileAtomicSync(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = temporaryPathFor(filePath);
  try {
    const fd = fs.openSync(temporaryPath, 'w', options.mode);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    options.signal?.throwIfAborted();
    renameWithRetrySync(temporaryPath, filePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
  syncDirectorySync(directory);
  storageCounters.atomicWrite('sync', byteLengthOf(content));
}

export async function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await replaceFile(filePath, content, options);
}

/** The async replacement itself, into a directory that must already exist. */
async function replaceFile(filePath: string, content: string | Uint8Array, options: AtomicWriteOptions): Promise<void> {
  const directory = path.dirname(filePath);
  const temporaryPath = temporaryPathFor(filePath);
  try {
    const handle = await fs.promises.open(temporaryPath, 'w', options.mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    options.signal?.throwIfAborted();
    await renameWithRetry(temporaryPath, filePath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true });
    throw error;
  }
  await syncDirectory(directory);
  storageCounters.atomicWrite('async', byteLengthOf(content));
}

/** Copies `source` to `target` with the same guarantees as a write: the target is the old file or the full copy. */
export function copyFileAtomicSync(source: string, target: string): void {
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = temporaryPathFor(target);
  let bytes = 0;
  try {
    fs.copyFileSync(source, temporaryPath);
    const fd = fs.openSync(temporaryPath, 'r+');
    try {
      fs.fsyncSync(fd);
      bytes = fs.fstatSync(fd).size;
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetrySync(temporaryPath, target);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
  syncDirectorySync(directory);
  storageCounters.atomicWrite('sync', bytes);
}

/** Reads `filePath` and hands its text to `parse`, which throws when the content is not a valid document. */
export function readValidatedSync<T>(filePath: string, parse: (raw: string) => T): T | null {
  // A latest-only write still queued is what this process last wrote: it is read before the file. It is this
  // process's own serialization, so a parse failure here is a bug and throws as it is, keeping no damaged copy.
  const queued = latestWrites.size > 0 ? latestWrites.get(path.resolve(filePath)) : undefined;
  if (queued && !queued.discarded) return parse(queued.content);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StoredFileError('STORAGE_UNREADABLE', filePath, `could not be read: ${String(error)}`, error);
  }
  try {
    return parse(raw);
  } catch (error) {
    const keptAt = keepDamagedCopy(filePath, raw);
    throw new StoredFileError(
      'STORAGE_CORRUPT',
      filePath,
      `is damaged (copy kept at ${keptAt}): ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/** Parses JSON and validates it; the parser for `readValidatedSync` when the document is plain JSON. */
export function parseJsonWith<T>(validate: (value: unknown) => T): (raw: string) => T {
  return (raw) => validate(JSON.parse(raw) as unknown);
}

function keepDamagedCopy(filePath: string, raw: string): string {
  const copyPath = `${filePath}.corrupt-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`;
  if (!fs.existsSync(copyPath)) writeFileAtomicSync(copyPath, raw);
  return copyPath;
}

/**
 * Latest-only writes, for a file that caches state its owner keeps elsewhere (a head beside its journal, a summary
 * beside the files it sums). The replacement runs on the async file API, so a Windows rename retry never blocks the
 * main thread. While one is queued, a newer write for the same path takes its place, so a burst costs one write, and
 * writes to one path never overlap or land out of order. `readValidatedSync` in this process sees the queued content
 * at once. The directory is never created: a write whose directory is gone (its session was deleted) is dropped, and
 * a directory these writes may target is deleted with `removeDirectoryAfterLatestWrites`. A crash loses at most the
 * queued content, which the owner rebuilds from what it keeps. Any other failure is reported to
 * `onLatestWriteFailure` and the file keeps its previous content.
 */
interface LatestWrite {
  content: string;
  version: number;
  written: number;
  /** The directory is being deleted: nothing more is written and readers no longer see the content. */
  discarded: boolean;
  done: Promise<void>;
}

export interface LatestWriteFailure {
  filePath: string;
  error: unknown;
}

const latestWrites = new Map<string, LatestWrite>();
/** Directories being deleted (each with a trailing separator): writes under them are refused until they are gone. */
const closingDirectories = new Set<string>();
const latestWriteFailureListeners = new Set<(failure: LatestWriteFailure) => void>();

/** Subscribes to latest-only writes that failed; returns the unsubscribe function. */
export function onLatestWriteFailure(listener: (failure: LatestWriteFailure) => void): () => void {
  latestWriteFailureListeners.add(listener);
  return () => latestWriteFailureListeners.delete(listener);
}

export function writeFileAtomicLatest(filePath: string, content: string): void {
  const key = path.resolve(filePath);
  for (const prefix of closingDirectories) if (key.startsWith(prefix)) return;
  storageCounters.latestRequested();
  const queued = latestWrites.get(key);
  if (queued) {
    queued.content = content;
    queued.version += 1;
    return;
  }
  const write: LatestWrite = { content, version: 1, written: 0, discarded: false, done: Promise.resolve() };
  latestWrites.set(key, write);
  write.done = drainLatestWrite(key, write);
}

async function drainLatestWrite(filePath: string, write: LatestWrite): Promise<void> {
  try {
    while (!write.discarded && write.written < write.version) {
      const { version, content } = write;
      storageCounters.latestSuperseded(version - write.written - 1);
      await replaceFile(filePath, content, {});
      write.written = version;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      storageCounters.latestFailed();
      for (const listener of latestWriteFailureListeners) listener({ filePath, error });
    }
  } finally {
    if (latestWrites.get(filePath) === write) latestWrites.delete(filePath);
  }
}

/**
 * Deletes a directory that latest-only writes may target. Writes queued under it are dropped and new ones refused
 * until it is gone; a replacement already running is awaited first, because Windows will not delete a directory
 * that holds an open temp file. The deletion itself is synchronous, so nothing runs between it and the caller's
 * next step.
 */
export async function removeDirectoryAfterLatestWrites(directory: string): Promise<void> {
  const prefix = `${path.resolve(directory)}${path.sep}`;
  closingDirectories.add(prefix);
  try {
    const running: Promise<void>[] = [];
    for (const [filePath, write] of latestWrites) {
      if (!filePath.startsWith(prefix)) continue;
      write.discarded = true;
      running.push(write.done);
    }
    await Promise.all(running);
    fs.rmSync(directory, { recursive: true, force: true });
  } finally {
    closingDirectories.delete(prefix);
  }
}

/** Resolves once every queued latest-only write, including ones queued meanwhile, has landed or failed. */
export async function flushLatestWrites(): Promise<void> {
  while (latestWrites.size > 0) await Promise.all([...latestWrites.values()].map((write) => write.done));
}
