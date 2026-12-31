import { z } from 'zod';

/**
 * The `{conditions, measurements}` result of GPU Tool's metric.* sampling operations (public contract, 度量与设备).
 * Conditions keep every published field: all of them decide whether two measurements may be compared.
 */
const eventId = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative();
const metric = z.looseObject({ metric_id: z.string().min(1), unified: z.string().nullable(), unit: z.string().min(1) });
const measured = { metric, method: z.string().min(1), passes: z.union([count, z.literal('unknown')]) };
const GpuMeasurementResultSchema = z.object({
  conditions: z.looseObject({
    warmup: count,
    workload: z.looseObject({
      kind: z.literal('renderdoc_replay'),
      capture_sha256: z.string().regex(/^[a-f0-9]{64}$/),
      replacement_ids: z.array(z.string().min(1)),
    }),
  }),
  measurements: z
    .array(
      z.discriminatedUnion('scope', [
        z.object({
          ...measured,
          scope: z.literal('event'),
          events: z.array(z.object({ event_id: eventId, samples: z.array(z.number().finite().nullable()).min(1) })),
        }),
        z.object({
          ...measured,
          scope: z.literal('frame'),
          range: z.object({ first_event_id: eventId, last_event_id: eventId }),
          samples: z.array(z.number().finite().positive()).min(1),
        }),
      ]),
    )
    .min(1),
});

export type GpuMeasurementResult = z.infer<typeof GpuMeasurementResultSchema>;
export type GpuEventMeasurement = Extract<GpuMeasurementResult['measurements'][number], { scope: 'event' }>;

export function parseGpuMeasurementResult(value: unknown): GpuMeasurementResult | null {
  const parsed = GpuMeasurementResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** One draw's value of one metric: the median of its known samples, which is the centre GPU Tool compares. */
export interface GpuMetricRow {
  eventId: number;
  metricId: string;
  value: number;
}

function median(samples: readonly number[]): number {
  const ordered = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

/**
 * The per-draw values in draw then metric order; a draw without a known sample has no row. Null when a draw appears
 * twice for one metric, or a measurement is not per draw.
 */
export function gpuMetricRows(measurements: GpuMeasurementResult['measurements']): GpuMetricRow[] | null {
  const rows: GpuMetricRow[] = [];
  const seen = new Set<string>();
  for (const measurement of measurements) {
    if (measurement.scope !== 'event') return null;
    for (const event of measurement.events) {
      const key = `${event.event_id}:${measurement.metric.metric_id}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const known = event.samples.filter((sample) => sample !== null);
      if (known.length)
        rows.push({ eventId: event.event_id, metricId: measurement.metric.metric_id, value: median(known) });
    }
  }
  return rows.sort((a, b) => a.eventId - b.eventId || a.metricId.localeCompare(b.metricId));
}
