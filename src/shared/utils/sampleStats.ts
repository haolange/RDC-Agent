export const SAMPLE_STATS = ['median', 'mean', 'min', 'max', 'sum'] as const;
export type SampleStat = (typeof SAMPLE_STATS)[number];

/** One statistic of a sample set; null for an empty set, which has no median or mean to report. */
export function sampleStat(values: readonly number[], stat: SampleStat): number | null {
  if (!values.length) return null;
  switch (stat) {
    case 'sum':
      return values.reduce((total, value) => total + value, 0);
    case 'mean':
      return values.reduce((total, value) => total + value, 0) / values.length;
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
    case 'median': {
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    }
  }
}
