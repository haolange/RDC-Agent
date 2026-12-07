import { renameAndSyncCounts } from '../platform/fileRename';
import type { StorageDiagnostics, StorageWriteCounter } from '@shared/types/performanceDiagnostics';

/**
 * Counts what the storage primitives write, so 性能诊断 can tell how much a long session costs the disk and how much
 * of it blocked the main thread. Each primitive counts its own work where it does it: atomic replacements in
 * `atomicFile.ts`, JSONL appends in `jsonl.ts`, rename retries and directory fsyncs in the platform layer.
 */
const emptyCounter = (): StorageWriteCounter => ({ writes: 0, bytes: 0, fsyncs: 0 });

export const byteLengthOf = (content: string | Uint8Array): number =>
  typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;

class StorageCounters {
  private readonly sync = emptyCounter();
  private readonly async = emptyCounter();
  private readonly appends = emptyCounter();

  /** One atomic replacement: the temp file's bytes and its fsync (the directory fsync is counted by the platform). */
  atomicWrite(mode: 'sync' | 'async', bytes: number): void {
    const counter = mode === 'sync' ? this.sync : this.async;
    counter.writes += 1;
    counter.bytes += bytes;
    counter.fsyncs += 1;
  }

  append(bytes: number, durable: boolean): void {
    this.appends.writes += 1;
    this.appends.bytes += bytes;
    if (durable) this.appends.fsyncs += 1;
  }

  snapshot(): StorageDiagnostics {
    const platform = renameAndSyncCounts();
    return {
      sync: { ...this.sync },
      async: { ...this.async },
      appends: { ...this.appends },
      directorySyncs: platform.directorySyncs,
      renameRetries: platform.renameRetries,
    };
  }
}

export const storageCounters = new StorageCounters();
