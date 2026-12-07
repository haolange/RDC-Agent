import { renameAndSyncCounts } from '../platform/fileRename';
import type {
  DelegationWriteSample,
  RequestSnapshotWriteSample,
  StorageDiagnostics,
  StorageWriteCounter,
} from '@shared/types/performanceDiagnostics';

/**
 * Counts what the storage primitives write, so 性能诊断 can tell how much a long session costs the disk and how much
 * of it blocked the main thread. Each primitive counts its own work where it does it: atomic replacements in
 * `atomicFile.ts`, JSONL appends in `jsonl.ts`, rename retries and directory fsyncs in the platform layer.
 */
const emptyCounter = (): StorageWriteCounter => ({ writes: 0, bytes: 0, fsyncs: 0 });
const SAMPLES_KEPT = 32;

export const byteLengthOf = (content: string | Uint8Array): number =>
  typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;

class StorageCounters {
  private readonly sync = emptyCounter();
  private readonly async = emptyCounter();
  private readonly appends = emptyCounter();
  private readonly latest = { requested: 0, superseded: 0, failed: 0 };
  private readonly delegations: DelegationWriteSample[] = [];
  private readonly requestSnapshots: RequestSnapshotWriteSample[] = [];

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

  latestRequested(): void {
    this.latest.requested += 1;
  }

  /** Queued versions a newer write replaced before they reached the disk. */
  latestSuperseded(count: number): void {
    this.latest.superseded += count;
  }

  latestFailed(): void {
    this.latest.failed += 1;
  }

  delegationFinished(sample: DelegationWriteSample): void {
    this.delegations.push(sample);
    if (this.delegations.length > SAMPLES_KEPT) this.delegations.shift();
  }

  requestSnapshotWritten(sample: RequestSnapshotWriteSample): void {
    this.requestSnapshots.push(sample);
    if (this.requestSnapshots.length > SAMPLES_KEPT) this.requestSnapshots.shift();
  }

  snapshot(): StorageDiagnostics {
    const platform = renameAndSyncCounts();
    return {
      sync: { ...this.sync },
      async: { ...this.async },
      appends: { ...this.appends },
      latest: { ...this.latest },
      directorySyncs: platform.directorySyncs,
      renameRetries: platform.renameRetries,
      delegations: this.delegations.map((sample) => ({ ...sample })),
      requestSnapshots: this.requestSnapshots.map((sample) => ({ ...sample })),
    };
  }
}

export const storageCounters = new StorageCounters();
