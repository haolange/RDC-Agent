import fs from 'node:fs';
import { currentHost, type HostDescriptor } from './host';

/**
 * Renaming a path (replacing a file, or moving a directory into place), and making the rename durable. The two
 * hosts differ in exactly these places:
 * - Windows: a reader, indexer or scanner that briefly holds the target open makes the rename fail with EBUSY,
 *   EPERM or EACCES; it succeeds once the handle closes, so the rename is retried for a short, bounded time.
 * - POSIX: the rename itself is atomic, but the new directory entry is only durable after the directory is fsynced.
 *   Windows has no directory handle to sync; NTFS journals the rename.
 */
const TRANSIENT_WINDOWS_RENAME = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RENAME_ATTEMPTS = 5;
const retryDelayMs = (attempt: number): number => 15 * (attempt + 1);

/** What these primitives did since launch; read by the storage counters in the runtime domain. */
const counts = { renameRetries: 0, directorySyncs: 0 };

export function renameAndSyncCounts(): Readonly<typeof counts> {
  return { ...counts };
}

function retryable(error: unknown, attempt: number, host: HostDescriptor): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return host.isWindows && code !== undefined && TRANSIENT_WINDOWS_RENAME.has(code) && attempt < RENAME_ATTEMPTS - 1;
}

export function renameWithRetrySync(
  source: string,
  target: string,
  host: HostDescriptor = currentHost(),
  rename = fs.renameSync,
): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(source, target);
      return;
    } catch (error) {
      if (!retryable(error, attempt, host)) throw error;
      counts.renameRetries += 1;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs(attempt));
    }
  }
}

/** The same retries without blocking: the main thread keeps running while it waits for the handle to close. */
export async function renameWithRetry(
  source: string,
  target: string,
  host: HostDescriptor = currentHost(),
  rename: (source: string, target: string) => Promise<void> = fs.promises.rename,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (!retryable(error, attempt, host)) throw error;
      counts.renameRetries += 1;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
    }
  }
}

export function syncDirectorySync(directory: string): void {
  if (currentHost().isWindows) return;
  const fd = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(fd);
    counts.directorySyncs += 1;
  } finally {
    fs.closeSync(fd);
  }
}

export async function syncDirectory(directory: string): Promise<void> {
  if (currentHost().isWindows) return;
  const handle = await fs.promises.open(directory, 'r');
  try {
    await handle.sync();
    counts.directorySyncs += 1;
  } finally {
    await handle.close();
  }
}
