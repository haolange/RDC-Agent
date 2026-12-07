import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MainThreadHealth, type MainThreadStallReport } from './mainThreadHealth';

const NS = 1e6;

let now = 0;
let health: MainThreadHealth;
const histogram = {
  // The histogram reads whole sampling intervals: 10 ms of resolution plus the delay.
  percentile: vi.fn((percent: number) => (percent === 50 ? 12 * NS : 22 * NS)),
  max: 50 * NS,
  reset: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
};

beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  health = new MainThreadHealth({ now: () => now, wallClock: () => 1_700_000_000_000 + now }, () => histogram);
});
afterEach(() => {
  health.stop();
  vi.useRealTimers();
});

/** Runs the next probe `lateMs` after it was due, as if the thread had been blocked that long. */
function tick(lateMs = 0): void {
  now += 100 + lateMs;
  vi.advanceTimersByTime(100);
}

it('rolls the delay beyond the sampling interval up once a minute and keeps the last 60 minutes', () => {
  health.start(() => undefined);
  vi.advanceTimersByTime(61 * 60_000);
  const snapshot = health.snapshot();
  expect(snapshot.minutes).toHaveLength(60);
  expect(snapshot.minutes[0]).toMatchObject({ p50Ms: 2, p99Ms: 12, maxMs: 40, stalls: 0 });
  expect(histogram.reset).toHaveBeenCalledTimes(61);
});

it('names the longest labelled operation in a blocked window and reports at most once per 30 s', () => {
  const reports: MainThreadStallReport[] = [];
  health.start((report) => reports.push(report));

  health.track('trace.persist', () => {
    now += 3;
  });
  health.track('snapshot.write', () => {
    now += 70;
  });
  // The two operations already moved the clock 73 ms, so the first probe fires 73 ms late.
  tick();
  tick(80);
  tick(10);
  tick(60);

  const stalls = health.snapshot().stalls;
  expect(stalls.map((stall) => [stall.label, stall.stallMs])).toEqual([
    ['snapshot.write', 73],
    [null, 80],
    [null, 60],
  ]);
  expect(stalls[0]?.operationMs).toBe(70);
  expect(reports).toEqual([{ stall: stalls[0], folded: 0 }]);

  for (let probe = 0; probe < 300; probe += 1) tick();
  tick(55);
  expect(reports).toHaveLength(2);
  expect(reports[1]?.folded).toBe(2);
  expect(health.snapshot().current.stalls).toBe(4);
});
