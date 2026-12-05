import { expect, it } from 'vitest';
import { lineChartLayout } from './lineChartLayout';

it('breaks a line at a missing value and marks the point no segment reaches', () => {
  const layout = lineChartLayout(
    400,
    ['f1', 'f2', 'f3', 'f4'],
    [{ id: 'a', label: 'A', tone: 'series-1', values: [{ value: 1 }, { value: 2 }, null, { value: 3 }] }],
  );
  const [line] = layout.lines;
  expect(line!.path.match(/M/g)).toHaveLength(2);
  expect(line!.points).toHaveLength(3);
  expect(layout.ticks[0]!.value).toBe(0);
});
