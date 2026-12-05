export interface LinearScale {
  domain: readonly [number, number];
  ticks: readonly number[];
  /** Maps a value onto the range given when the scale was built. */
  at: (value: number) => number;
}

const NICE_STEPS = [1, 2, 2.5, 5, 10] as const;

/** A round step near `span / count`: 1, 2, 2.5 or 5 times a power of ten. */
export function niceStep(span: number, count: number): number {
  if (span <= 0 || count <= 0) return 1;
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = NICE_STEPS.find((candidate) => candidate * power >= raw) ?? 10;
  return step * power;
}

/**
 * A linear scale widened to round ticks, about `tickCount` of them. A magnitude scale holds zero, so bars and lines
 * grow from one baseline; a scale of positions (a timeline's start and end offsets) spans only the values.
 */
export function linearScale(
  values: readonly number[],
  range: readonly [number, number],
  tickCount = 4,
  zero: 'include' | 'span' = 'include',
): LinearScale {
  const low = zero === 'include' ? Math.min(0, ...values) : Math.min(...values);
  const high = zero === 'include' ? Math.max(0, ...values) : Math.max(...values);
  const step = niceStep(high - low || 1, tickCount);
  const domainLow = Math.floor(low / step) * step;
  const domainHigh = Math.max(Math.ceil(high / step) * step, domainLow + step);
  const ticks: number[] = [];
  for (let tick = domainLow; tick <= domainHigh + step / 2; tick += step) ticks.push(Number(tick.toPrecision(12)));
  const [rangeStart, rangeEnd] = range;
  const span = domainHigh - domainLow;
  return {
    domain: [domainLow, domainHigh],
    ticks,
    at: (value) => rangeStart + ((value - domainLow) / span) * (rangeEnd - rangeStart),
  };
}

/**
 * A horizontal bar from the baseline to `end`, square at the baseline and with a rounded data end (4px or less when
 * the bar is shorter or thinner than that).
 */
export function horizontalBarPath(baseline: number, end: number, top: number, thickness: number): string {
  const length = Math.abs(end - baseline);
  if (length === 0) return '';
  const direction = end >= baseline ? 1 : -1;
  const radius = Math.min(4, thickness / 2, length);
  const neck = end - direction * radius;
  const bottom = top + thickness;
  return [
    `M${baseline},${top}`,
    `H${neck}`,
    `Q${end},${top} ${end},${top + radius}`,
    `V${bottom - radius}`,
    `Q${end},${bottom} ${neck},${bottom}`,
    `H${baseline}`,
    'Z',
  ].join(' ');
}
