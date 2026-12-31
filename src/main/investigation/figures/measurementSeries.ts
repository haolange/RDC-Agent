import { z } from 'zod';
import {
  MEASUREMENT_UNITS,
  type MeasurementKey,
  type MeasurementMethod,
  type MeasurementUnit,
} from '@shared/types/investigationFigures';
import { gpuMetricRows, parseGpuMeasurementResult } from '../../gpu-tool/gpuMeasurementResult';
import type { GpuExecutionReceipt } from '../../gpu-tool/GpuExecutionReceipts';

/** A signed measurement as figures use it: an image identity, or numeric samples in the unit the method fixes. */
export type ParsedMeasurement =
  | { method: 'image'; sha256: string }
  | {
      method: MeasurementMethod;
      unit: MeasurementUnit;
      values: number[];
      /** The draw (and metric) of each value, in the values' order; absent for frame timing. */
      keys?: MeasurementKey[];
    };

const finiteSamples = z.array(z.number().finite()).min(1);
const ImageValues = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/i), bytes: z.number() });
const distinctKeys = (keys: readonly MeasurementKey[]) =>
  new Set(keys.map((key) => `${key.eventId}:${key.metricId ?? ''}`)).size === keys.length;

/**
 * The receipt's validated values, keyed back to the event and metric identities its native result carried. The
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
  const result = parseGpuMeasurementResult(receipt.result);
  const rows = result && gpuMetricRows(result.measurements);
  if (!rows || rows.length !== values.data.length) return null;
  const keys = rows.map(({ eventId, metricId }) =>
    evidence.method === 'counters' ? { eventId, metricId } : { eventId },
  );
  return distinctKeys(keys) ? { method: evidence.method, unit, values: values.data, keys } : null;
}
