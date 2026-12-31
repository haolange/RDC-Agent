/** The `{conditions, measurements}` results GPU Tool's metric.* sampling operations answer with. */
export const CAPTURE_SHA256_FIXTURE = 'c'.repeat(64);

const conditions = (warmup: number, replacementIds: readonly string[]) => ({
  backend: 'renderdoc',
  device: { vendor: 'fixture', name: 'fixture', driver: '1', pci_device_id: '1', architecture: 'unknown' },
  api: 'D3D12',
  workload: {
    kind: 'renderdoc_replay',
    remote: false,
    capture_sha256: CAPTURE_SHA256_FIXTURE,
    replacement_ids: [...replacementIds],
  },
  warmup,
  clock_state: 'unknown',
});

const metric = (metricId: string, unified: string | null, unit: string) => ({
  metric_id: metricId,
  name: metricId,
  unified,
  category: null,
  unit,
  source: 'builtin',
});

export function eventMetricResult(input: {
  /** Seconds per draw of the GPU duration. */
  durations?: ReadonlyArray<readonly [eventId: number, seconds: number]>;
  /** Named counters instead of the duration: one `[eventId, value]` list per metric id. */
  counters?: Readonly<Record<string, ReadonlyArray<readonly [number, number]>>>;
  warmup?: number;
  replacementIds?: readonly string[];
}) {
  const series = input.counters
    ? Object.entries(input.counters).map(([id, rows]) => ({ metric: metric(id, null, 'absolute'), rows }))
    : [{ metric: metric('renderdoc:1', 'gpu_duration', 'seconds'), rows: input.durations ?? [] }];
  return {
    conditions: conditions(input.warmup ?? 0, input.replacementIds ?? []),
    measurements: series.map(({ metric: label, rows }) => ({
      metric: label,
      scope: 'event',
      method: 'per_event_replay',
      passes: 1,
      events: rows.map(([eventId, value]) => ({ event_id: eventId, samples: [value] })),
    })),
  };
}

export function frameMetricResult(samples: readonly number[], options: { warmup?: number } = {}) {
  return {
    conditions: conditions(options.warmup ?? 1, []),
    measurements: [
      {
        metric: metric('renderdoc:frame', 'frame_gpu_duration', 'seconds'),
        scope: 'frame',
        method: 'whole_replay_timestamps',
        passes: 1,
        range: { first_event_id: 1, last_event_id: 21 },
        samples: [...samples],
      },
    ],
  };
}
