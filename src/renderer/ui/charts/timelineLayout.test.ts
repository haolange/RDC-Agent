import { expect, it } from 'vitest';
import { timelineLayout } from './timelineLayout';

it('spans the axis from the earliest start to the latest end and keeps an instant visible', () => {
  const layout = timelineLayout(600, [
    { label: 'Shadow', start: 2, end: 5 },
    { label: 'Marker', start: 4, end: 4 },
  ]);
  const [shadow, marker] = layout.rows;
  expect(shadow!.x).toBeCloseTo(layout.plot.left, 0);
  expect(marker!.width).toBe(1);
  expect(layout.ticks.at(-1)!.x).toBeLessThanOrEqual(layout.plot.right + 0.5);
});
