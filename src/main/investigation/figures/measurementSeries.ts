import { z } from 'zod';
import {
  MEASUREMENT_UNITS,
  type MeasurementKey,
  type MeasurementMethod,
  type MeasurementUnit,
} from '@shared/types/investigationFigures';
import type { GpuExecutionReceipt } from '../../gpu-tool/GpuExecutionReceipts';

/** A signed measurement as figures use it: an image identity, or numeric samples in the unit the method fixes. */
export type ParsedMeasurement =
  | { method: 'image'; sha256: string }
  | {
      method: MeasurementMethod;
      unit: MeasurementUnit;
      values: number[];
      /** The draw (and counter) of each value, in the values' order; absent for frame timing. */
      keys?: MeasurementKey[];
    };

const finiteSamples = z.array(z.number().finite()).min(1);
const ImageValues = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/i), bytes: z.number() });
const EventDurationRows = z.array(z.object({ event_id: z.number().int().nonnegative() })).min(1);
const CounterRows = z
  .array(z.object({ event_id: z.number().int().nonnegative(), counter_id: z.number().int() }))
  .min(1);

const distinctKeys = (keys: readonly MeasurementKey[]) =>
  new Set(keys.map((key) => `${key.eventId}:${key.counterId ?? ''}`)).size === keys.length;

/**
 * The receipt's validated values, keyed back to the event and counter identities its native result carried. The
 * receipt store already verified the signature and digests; a shape this reader does not know, or a draw sampled
 * twice, yields no measurement.
 */
export function parseMeasurement(receipt: GpuExecutionReceipt): ParsedMeasurement | null {
  const { evidence } = receipt;
  if (evidence.kind !== 'measurement') return null;
  if (evidence.method === 'image') {
    const image = ImageValues.safeParse(evidence.values);
    return image.success ? { method: 'image', sha256: image.data.sha256.toLowerCase() } : null;
  }
  const values = finiteSamples.safeParse(evidence.values);
  if (!values.success) return null;
  const unit = MEASUREMENT_UNITS[evidence.method];
  if (evidence.method === 'frame_timing') return { method: 'frame_timing', unit, values: values.data };
  if (evidence.method === 'event_durations') {
    const rows = EventDurationRows.safeParse(receipt.result.event_durations);
    if (!rows.success || rows.data.length !== values.data.length) return null;
    const keys = rows.data.map((row) => ({ eventId: row.event_id })).sort((a, b) => a.eventId - b.eventId);
    return distinctKeys(keys) ? { method: 'event_durations', unit, values: values.data, keys } : null;
  }
  const perf = receipt.result.perf;
  const rows = CounterRows.safeParse(perf && typeof perf === 'object' ? (perf as { samples?: unknown }).samples : null);
  if (!rows.success || rows.data.length !== values.data.length) return null;
  const keys = rows.data
    .map((row) => ({ eventId: row.event_id, counterId: row.counter_id }))
    .sort((a, b) => a.eventId - b.eventId || a.counterId - b.counterId);
  return distinctKeys(keys) ? { method: 'counters', unit, values: values.data, keys } : null;
}
