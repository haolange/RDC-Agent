import { TIME_FORMATS, type ValueFormat } from '@shared/types/presentationBlocks';
import type { AppLanguage } from '@shared/types/settings';

type DisplayUnit =
  | 'second'
  | 'millisecond'
  | 'microsecond'
  | 'percent'
  | 'byte'
  | 'kilobyte'
  | 'megabyte'
  | 'gigabyte'
  | 'usd'
  | 'tokens';

/** One display unit shared by every value of a figure, so a chart's ticks, labels and table read alike. */
export interface ValueScale {
  display: DisplayUnit | null;
  /** Multiplies a recorded value into the display unit. */
  factor: number;
}

const SECONDS_PER_UNIT: Readonly<Record<string, number>> = { seconds: 1, milliseconds: 1e-3, microseconds: 1e-6 };

const BYTE_STEPS: ReadonlyArray<readonly [DisplayUnit, number]> = [
  ['gigabyte', 1e9],
  ['megabyte', 1e6],
  ['kilobyte', 1e3],
];

const formatters = new Map<string, Intl.NumberFormat>();
function formatter(language: AppLanguage, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${language}:${JSON.stringify(options)}`;
  const existing = formatters.get(key);
  if (existing) return existing;
  const created = new Intl.NumberFormat(language, options);
  formatters.set(key, created);
  return created;
}

const largestOf = (values: readonly number[]) => values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

/**
 * The display unit that reads best for the largest of `values`: a time in seconds, milliseconds or microseconds, a
 * fraction as a percentage, bytes in decimal steps, dollars as currency and tokens compactly; a count or bare number
 * keeps no unit.
 */
export function valueScale(format: ValueFormat, values: readonly number[]): ValueScale {
  if (TIME_FORMATS.has(format)) {
    const toSeconds = SECONDS_PER_UNIT[format]!;
    const largest = largestOf(values) * toSeconds;
    if (largest >= 1) return { display: 'second', factor: toSeconds };
    if (largest >= 1e-3) return { display: 'millisecond', factor: toSeconds * 1e3 };
    return { display: 'microsecond', factor: toSeconds * 1e6 };
  }
  if (format === 'percent') return { display: 'percent', factor: 100 };
  if (format === 'usd' || format === 'tokens') return { display: format, factor: 1 };
  if (format === 'bytes') {
    const largest = largestOf(values);
    const step = BYTE_STEPS.find(([, size]) => largest >= size);
    return step ? { display: step[0], factor: 1 / step[1] } : { display: 'byte', factor: 1 };
  }
  return { display: null, factor: 1 };
}

const fractionDigits = (scaled: number, display: DisplayUnit | null): number => {
  const magnitude = Math.abs(scaled);
  if (display === null && Number.isInteger(scaled)) return 0;
  if (magnitude >= 100) return 0;
  if (magnitude >= 10) return 1;
  return 2;
};

export interface FormatScaledOptions {
  /** Drops the unit, for axis ticks whose unit the axis names once. */
  unitless?: boolean;
  /** Writes a plus sign on positive values, for differences. */
  signed?: boolean;
}

/** A recorded value in the scale's display unit, in the interface language's number formatting. */
export function formatScaled(
  language: AppLanguage,
  value: number,
  scale: ValueScale,
  options: FormatScaledOptions = {},
): string {
  const scaled = value * scale.factor;
  const signDisplay = options.signed ? 'exceptZero' : 'auto';
  if (scale.display === 'tokens')
    return formatter(language, { notation: 'compact', maximumFractionDigits: 1, signDisplay }).format(scaled);
  if (scale.display === 'usd') {
    const cents = Math.abs(scaled) > 0 && Math.abs(scaled) < 0.01 ? 4 : 2;
    const currency: Intl.NumberFormatOptions = options.unitless ? {} : { style: 'currency', currency: 'USD' };
    return formatter(language, { ...currency, maximumFractionDigits: cents, signDisplay }).format(scaled);
  }
  const unitOptions: Intl.NumberFormatOptions =
    scale.display && !options.unitless ? { style: 'unit', unit: scale.display, unitDisplay: 'short' } : {};
  return formatter(language, {
    ...unitOptions,
    maximumFractionDigits: fractionDigits(scaled, scale.display),
    signDisplay,
  }).format(scaled);
}

/** The scale's unit on its own (ms, µs, s), for an axis title; empty for plain counts. */
export function scaleUnitLabel(language: AppLanguage, scale: ValueScale): string {
  if (!scale.display || scale.display === 'tokens') return '';
  if (scale.display === 'usd') return 'USD';
  const parts = formatter(language, { style: 'unit', unit: scale.display, unitDisplay: 'short' }).formatToParts(1);
  return parts
    .filter((part) => part.type === 'unit')
    .map((part) => part.value)
    .join('');
}

/** One value on its own, in the display unit that reads best for it. */
export function formatValue(language: AppLanguage, value: number, format: ValueFormat): string {
  return formatScaled(language, value, valueScale(format, [value]));
}

/** A relative change from `from` to `to` as a signed percentage, or null when `from` is zero. */
export function formatChange(language: AppLanguage, from: number, to: number): string | null {
  if (from === 0) return null;
  return formatter(language, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(
    (to - from) / Math.abs(from),
  );
}
