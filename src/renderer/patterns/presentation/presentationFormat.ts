import { formatScaled, scaleUnitLabel, valueScale } from '../../lib/valueFormat';
import type { ChartFormatters, ChartTone } from '../../ui/charts/chartTypes';
import type { SeriesRole, ValueFormat } from '@shared/types/presentationBlocks';
import type { AppLanguage } from '@shared/types/settings';

/** One display unit for every value a figure shows, so its ticks, tooltips and data table read alike. */
export function chartFormatters(
  language: AppLanguage,
  format: ValueFormat,
  values: readonly number[],
): ChartFormatters {
  const scale = valueScale(format, values);
  return {
    value: (value) => formatScaled(language, value, scale),
    tick: (value) => formatScaled(language, value, scale, { unitless: true }),
    unit: scaleUnitLabel(language, scale),
  };
}

const NUMBERED_TONES: readonly ChartTone[] = ['series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6'];

/**
 * The fixed hues of the three experiment phases; every other series takes the numbered hues in its order. Main
 * resolves at most six series per chart, one per numbered hue.
 */
export function seriesTone(role: SeriesRole | undefined, index: number): ChartTone {
  return role ?? NUMBERED_TONES[index]!;
}
