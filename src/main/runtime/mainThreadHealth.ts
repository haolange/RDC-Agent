import { monitorEventLoopDelay, performance, type ELDHistogram } from 'node:perf_hooks';
import type { EventLoopDiagnostics, EventLoopMinute, MainThreadStall } from '@shared/types/performanceDiagnostics';

/**
 * How responsive the main thread has been. Every synchronous millisecond here is a millisecond the window cannot be
 * dragged or scrolled, so this watches the event loop the whole time the app runs:
 * - `monitorEventLoopDelay` gives the delay distribution, rolled up once a minute (the last 60 minutes are kept).
 * - A probe timer notices a block longer than 50 ms when it fires late, and names the longest labelled operation
 *   that ran inside the blocked window. Operations are labelled by running them through `track`; only those
 *   taking 5 ms or more are remembered. A stall is reported to the runtime log at most once per 30 s, with how many
 *   were folded into that report.
 */
const MINUTE_MS = 60_000;
const MINUTES_KEPT = 60;
const STALLS_KEPT = 60;
const OPERATIONS_KEPT = 64;
const PROBE_INTERVAL_MS = 100;
const STALL_THRESHOLD_MS = 50;
const OPERATION_THRESHOLD_MS = 5;
const REPORT_INTERVAL_MS = 30_000;
const HISTOGRAM_RESOLUTION_MS = 10;

type DelayHistogram = Pick<ELDHistogram, 'percentile' | 'max' | 'reset' | 'enable' | 'disable'>;

interface LabelledOperation {
  label: string;
  startedAt: number;
  endedAt: number;
}

export interface MainThreadStallReport {
  stall: MainThreadStall;
  /** Stalls since the previous report that were not reported on their own. */
  folded: number;
}

export interface MainThreadHealthClock {
  /** Monotonic milliseconds. */
  now: () => number;
  /** Wall-clock milliseconds for the timestamps the diagnostics carry. */
  wallClock: () => number;
}

const NANOSECONDS_PER_MS = 1e6;
const roundMs = (value: number): number => Math.round(value * 10) / 10;
/**
 * The histogram records the whole interval between its samples, so an idle loop reads as the sampling resolution;
 * the delay is what comes on top of it.
 */
const delayMs = (intervalNs: number): number =>
  roundMs(Math.max(0, intervalNs / NANOSECONDS_PER_MS - HISTOGRAM_RESOLUTION_MS));

function pushBounded<T>(ring: T[], item: T, limit: number): void {
  ring.push(item);
  if (ring.length > limit) ring.splice(0, ring.length - limit);
}

export class MainThreadHealth {
  private histogram: DelayHistogram | null = null;
  private timers: NodeJS.Timeout[] = [];
  private readonly minutes: EventLoopMinute[] = [];
  private readonly stalls: MainThreadStall[] = [];
  private readonly operations: LabelledOperation[] = [];
  private lastProbeAt = 0;
  private stallsThisMinute = 0;
  private lastReportAt = Number.NEGATIVE_INFINITY;
  private folded = 0;
  private report: (report: MainThreadStallReport) => void = () => undefined;

  constructor(
    private readonly clock: MainThreadHealthClock = { now: () => performance.now(), wallClock: () => Date.now() },
    private readonly createHistogram: () => DelayHistogram = () =>
      monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS }),
  ) {}

  start(report: (report: MainThreadStallReport) => void): void {
    this.report = report;
    this.histogram = this.createHistogram();
    this.histogram.enable();
    this.lastProbeAt = this.clock.now();
    const probe = setInterval(() => this.probe(), PROBE_INTERVAL_MS);
    const rollup = setInterval(() => this.rollMinute(), MINUTE_MS);
    probe.unref();
    rollup.unref();
    this.timers = [probe, rollup];
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.histogram?.disable();
    this.histogram = null;
  }

  /** Runs `operation` and remembers it under `label` when its synchronous part blocked the thread for 5 ms or more. */
  track<T>(label: string, operation: () => T): T {
    const startedAt = this.clock.now();
    try {
      return operation();
    } finally {
      const endedAt = this.clock.now();
      if (endedAt - startedAt >= OPERATION_THRESHOLD_MS) {
        pushBounded(this.operations, { label, startedAt, endedAt }, OPERATIONS_KEPT);
      }
    }
  }

  snapshot(): EventLoopDiagnostics {
    return {
      current: this.currentMinute(),
      minutes: [...this.minutes],
      stalls: [...this.stalls],
    };
  }

  private currentMinute(): EventLoopMinute {
    const histogram = this.histogram;
    return {
      endedAt: this.clock.wallClock(),
      p50Ms: histogram ? delayMs(histogram.percentile(50)) : 0,
      p99Ms: histogram ? delayMs(histogram.percentile(99)) : 0,
      maxMs: histogram ? delayMs(histogram.max) : 0,
      stalls: this.stallsThisMinute,
    };
  }

  private rollMinute(): void {
    pushBounded(this.minutes, this.currentMinute(), MINUTES_KEPT);
    this.histogram?.reset();
    this.stallsThisMinute = 0;
  }

  private probe(): void {
    const now = this.clock.now();
    const windowStart = this.lastProbeAt;
    this.lastProbeAt = now;
    const stallMs = now - windowStart - PROBE_INTERVAL_MS;
    if (stallMs <= STALL_THRESHOLD_MS) return;
    const culprit = this.longestOperationWithin(windowStart, now);
    const stall: MainThreadStall = {
      at: this.clock.wallClock(),
      stallMs: roundMs(stallMs),
      label: culprit?.label ?? null,
      operationMs: culprit ? roundMs(culprit.endedAt - culprit.startedAt) : null,
    };
    pushBounded(this.stalls, stall, STALLS_KEPT);
    this.stallsThisMinute += 1;
    if (now - this.lastReportAt < REPORT_INTERVAL_MS) {
      this.folded += 1;
      return;
    }
    this.lastReportAt = now;
    const folded = this.folded;
    this.folded = 0;
    this.report({ stall, folded });
  }

  private longestOperationWithin(windowStart: number, windowEnd: number): LabelledOperation | null {
    let longest: LabelledOperation | null = null;
    for (const operation of this.operations) {
      if (operation.endedAt <= windowStart || operation.startedAt >= windowEnd) continue;
      if (!longest || operation.endedAt - operation.startedAt > longest.endedAt - longest.startedAt)
        longest = operation;
    }
    return longest;
  }
}

/** The process-wide monitor; synchronous storage and composition work runs through `mainThreadHealth.track`. */
export const mainThreadHealth = new MainThreadHealth();
