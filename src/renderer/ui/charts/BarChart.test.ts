// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BarChart } from './BarChart';
import { linearScale } from './chartScale';
import type { ChartSeries } from './chartTypes';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('widens a magnitude scale to round ticks from zero', () => {
  expect(linearScale([3.2, 17.4], [0, 100]).ticks).toEqual([0, 5, 10, 15, 20]);
});

it('draws the first categories it is limited to, a bar per present value, and lists every row as data', async () => {
  const series: ChartSeries[] = [
    { id: 'baseline', label: 'Baseline', tone: 'baseline', values: [{ value: 9 }, { value: 4 }, { value: 1 }] },
    { id: 'variant', label: 'Variant', tone: 'variant', values: [{ value: 6 }, null, { value: 2 }] },
  ];
  await act(async () =>
    root.render(
      createElement(BarChart, {
        title: 'Draw duration',
        categoryHeader: 'Draw',
        categories: ['Draw 12', 'Draw 18', 'Draw 30'],
        series,
        plotLimit: 2,
        format: { value: (value) => `${value} µs`, tick: String, unit: 'µs' },
      }),
    ),
  );
  expect(host.querySelectorAll('.ui-chart-bar')).toHaveLength(3);
  expect(host.querySelectorAll('.ui-chart-legend-item')).toHaveLength(2);
  expect(host.querySelector('svg')?.textContent).not.toContain('Draw 30');
  await act(async () => host.querySelector<HTMLButtonElement>('.ui-chart-data-toggle')!.click());
  const rows = [...host.querySelectorAll('tbody tr')].map((row) => row.textContent);
  expect(rows).toEqual(['Draw 129 µs6 µs', 'Draw 184 µs—', 'Draw 301 µs2 µs']);
});
