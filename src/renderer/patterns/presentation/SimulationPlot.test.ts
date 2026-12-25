import { sampleSimulation } from '@shared/utils/simulation';
import { expect, it } from 'vitest';
import { snapControl } from './SimulationPlot';

it('aligns cursor picks and typed values with the control grid, even below zero and past the last step', () => {
  const axis = { name: 'bias', label: 'Bias', initial: 0, min: -0.3, max: 0.34, step: 0.1 };
  expect([-1, 0.12, 0.16, 0.34, 1].map((n) => snapControl(axis, n))).toEqual([-0.3, 0.1, 0.2, 0.3, 0.3]);
});

it('compares every edited parameter against the original values, independent of the last sampled endpoint', () => {
  const simulation = {
    type: 'simulation' as const,
    title: 'Budget',
    controls: [
      { name: 'fps', label: 'FPS', min: 30, max: 240, step: 1, initial: 60 },
      { name: 'reserve', label: 'Reserve', min: 0, max: 5, step: 1, initial: 2 },
    ],
    series: [{ label: 'Available', expression: '1000/fps-reserve' }],
  };
  const result = sampleSimulation({ simulation, values: { fps: 120, reserve: 3 } });
  expect(result.initial[0]).toBeCloseTo(14.66667);
  expect(result.values[0]).toBeCloseTo(5.33333);
  expect(result.lines[0]![0]).toBeCloseTo(30.33333);
});
