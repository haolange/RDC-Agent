/**
 * What the main process measured about itself since launch, for 设置 › 常规 › 性能诊断. It leaves the app only
 * through 复制诊断信息; nothing here is shown on a product surface.
 */

/** Event-loop delay over one minute, from `monitorEventLoopDelay`. */
export interface EventLoopMinute {
  endedAt: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Blocks longer than the stall threshold seen in this minute. */
  stalls: number;
}

/** One block of the main thread longer than the stall threshold, with the labelled operation that overlapped it. */
export interface MainThreadStall {
  at: number;
  stallMs: number;
  /** The longest labelled operation inside the blocked window; null when none was labelled. */
  label: string | null;
  operationMs: number | null;
}

export interface EventLoopDiagnostics {
  /** The minute in progress. */
  current: EventLoopMinute;
  /** Completed minutes, oldest first, at most 60. */
  minutes: EventLoopMinute[];
  /** Recent stalls, oldest first, at most 60. */
  stalls: MainThreadStall[];
}

export interface StorageWriteCounter {
  writes: number;
  bytes: number;
  fsyncs: number;
}

/** What one finished delegation wrote to its journal, to tell the journal's write amplification. */
export interface DelegationWriteSample {
  finishedAt: number;
  durationMs: number;
  /** Bytes appended to the journal. */
  appendBytes: number;
  /** Bytes its blocks held when it finished: their shapes and text cells. */
  contentBytes: number;
  persists: number;
  headWrites: number;
  /** Change notices sent to the renderer. */
  publishes: number;
}

/** What one request snapshot wrote: its manifest, and the parts of it no earlier request of its scope stored. */
export interface RequestSnapshotWriteSample {
  at: number;
  manifestBytes: number;
  /** Parts the request names: one per message, plus its prompt, tools, plan and controls. */
  parts: number;
  newParts: number;
  newPartBytes: number;
}

/** Writes through the storage primitives since launch. */
export interface StorageDiagnostics {
  /** Atomic replacements that block the main thread until durable. */
  sync: StorageWriteCounter;
  /** Atomic replacements on the async file API. */
  async: StorageWriteCounter;
  /** Lines appended to JSONL logs and delegation journals. */
  appends: StorageWriteCounter;
  /**
   * Latest-only writes of cache files: how many were asked for, how many a newer one replaced before they reached
   * the disk, and how many failed. The ones that ran are counted in `async`.
   */
  latest: { requested: number; superseded: number; failed: number };
  /** Directory entries made durable after a rename (POSIX only). */
  directorySyncs: number;
  /** Renames retried because Windows held the target open. */
  renameRetries: number;
  /** The most recently finished delegations, oldest first, at most 32. */
  delegations: DelegationWriteSample[];
  /** The most recent request snapshots, oldest first, at most 32. */
  requestSnapshots: RequestSnapshotWriteSample[];
}

export interface ProcessMemorySample {
  type: string;
  /** Working set in KiB, as Electron reports it. */
  workingSetKb: number;
  peakWorkingSetKb: number;
}

export interface PerformanceDiagnostics {
  capturedAt: number;
  uptimeMs: number;
  mainMemory: {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
  };
  processes: ProcessMemorySample[];
  eventLoop: EventLoopDiagnostics;
  storage: StorageDiagnostics;
}
