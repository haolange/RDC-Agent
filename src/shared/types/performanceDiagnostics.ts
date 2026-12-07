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

/** Writes through the storage primitives since launch. */
export interface StorageDiagnostics {
  /** Atomic replacements that block the main thread until durable. */
  sync: StorageWriteCounter;
  /** Atomic replacements on the async file API. */
  async: StorageWriteCounter;
  /** Lines appended to JSONL logs. */
  appends: StorageWriteCounter;
  /** Directory entries made durable after a rename (POSIX only). */
  directorySyncs: number;
  /** Renames retried because Windows held the target open. */
  renameRetries: number;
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
