import { expect, it } from 'vitest';
import { experimentImageSet, measurementChart } from './experimentFigureModel';
import type { FigureImage } from '@shared/types/investigationFigures';

const image = (name: string, overrides: Partial<FigureImage>): FigureImage => ({
  uri: `session://tool-outputs/image-${name}.png`,
  expectedHash: name,
  phase: null,
  visualRole: null,
  ...overrides,
});

const labels = {
  phase: (phase: string) => phase,
  frameTiming: 'Frame time',
  event: (eventId: number) => `Draw ${eventId}`,
  counter: (eventId: number, counterId: number) => `Draw ${eventId} · ${counterId}`,
};

it('pairs the named before and after, falls back to signed phases, and leaves an unpaired set to the gallery', () => {
  const named = image('named-before', { visualRole: 'before', phase: 'baseline' });
  const variant = image('variant', { phase: 'variant' });
  const restored = image('restored', { phase: 'restored' });
  const diff = image('diff', { visualRole: 'diff' });
  const extra = image('extra', {});
  expect(experimentImageSet([extra, restored, diff, variant, named])).toEqual({
    before: named,
    after: variant,
    diff,
    restored,
    rest: [extra],
  });
  expect(experimentImageSet([variant, extra])).toEqual({ rest: [variant, extra] });
});

it('charts frame timing as one group of medians with their spread', () => {
  const chart = measurementChart(
    {
      method: 'frame_timing',
      unit: 'seconds',
      samples: { baseline: [0.02, 0.016, 0.018], variant: [0.012, 0.011], restored: [0.017, 0.019, 0.018] },
    },
    labels,
  );
  expect(chart.categories).toEqual(['Frame time']);
  expect(chart.series.map((entry) => entry.values[0])).toEqual([
    { value: 0.018, low: 0.016, high: 0.02 },
    { value: 0.0115, low: 0.011, high: 0.012 },
    { value: 0.018, low: 0.017, high: 0.019 },
  ]);
});

it('charts keyed rows largest first and leaves a draw a step did not sample empty', () => {
  const chart = measurementChart(
    {
      method: 'event_durations',
      unit: 'microseconds',
      rows: [
        { eventId: 12, values: { baseline: 4, variant: 2, restored: 4 } },
        { eventId: 18, values: { baseline: null, variant: 9, restored: null } },
      ],
    },
    labels,
  );
  expect(chart.categories).toEqual(['Draw 18', 'Draw 12']);
  expect(chart.series.find((entry) => entry.id === 'baseline')?.values).toEqual([null, { value: 4 }]);
  expect(chart.values).toHaveLength(4);
});
