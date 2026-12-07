import { sampleStat } from './sampleStats';
import type { ExperimentMeasurement } from '../types/investigationFigures';

export interface MeasurementHeadline {
  baseline: number;
  variant: number;
  /** For event durations, how many draws both steps sampled and the two totals add up. */
  draws?: number;
}

/**
 * Baseline and variant as one comparable pair: the frame-time medians, or event durations summed over the draws both
 * steps sampled. Counters have no single figure that sums them; a pair one step did not sample has none either.
 */
export function measurementHeadline(measurement: ExperimentMeasurement): MeasurementHeadline | null {
  if (measurement.method === 'counters') return null;
  if (measurement.method === 'frame_timing') {
    const baseline = sampleStat(measurement.samples.baseline, 'median');
    const variant = sampleStat(measurement.samples.variant, 'median');
    return baseline === null || variant === null ? null : { baseline, variant };
  }
  const both = measurement.rows.flatMap(({ values: { baseline, variant } }) =>
    baseline !== null && variant !== null ? [{ baseline, variant }] : [],
  );
  const baseline = sampleStat(
    both.map((pair) => pair.baseline),
    'sum',
  );
  const variant = sampleStat(
    both.map((pair) => pair.variant),
    'sum',
  );
  return baseline === null || variant === null ? null : { baseline, variant, draws: both.length };
}
