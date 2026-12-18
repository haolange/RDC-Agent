import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { RightRailEmptyVisual } from './RightRailEmptyVisuals';
import type { RightRailEmptyKind } from './RightRailEmptyState';

const render = (kind: RightRailEmptyKind) =>
  new DOMParser().parseFromString(renderToStaticMarkup(createElement(RightRailEmptyVisual, { kind })), 'text/html').body
    .firstElementChild!;

it('outlines the plan as numbered nodes 1 to 3, each with a title bar, hidden from assistive tech', () => {
  const ghost = render('tasks');
  expect(ghost.getAttribute('aria-hidden')).toBe('true');
  expect(ghost.classList.contains('is-tasks')).toBe(true);
  expect([...ghost.querySelectorAll('.task-status-marker-number')].map((node) => node.textContent)).toEqual([
    '1',
    '2',
    '3',
  ]);
  expect(ghost.querySelectorAll('.right-rail-ghost-row .right-rail-ghost-bar')).toHaveLength(3);
});

it('outlines file and resource cards as icon tiles with name bars, and the capture card as one frame', () => {
  for (const kind of ['artifacts', 'outputs', 'context'] as const) {
    const ghost = render(kind);
    expect(ghost.classList.contains('is-rows')).toBe(true);
    expect(ghost.querySelectorAll('.right-rail-ghost-tile svg')).toHaveLength(2);
    expect(ghost.querySelectorAll('.right-rail-ghost-bar')).toHaveLength(2);
  }
  const frame = render('capture');
  expect(frame.classList.contains('is-frame')).toBe(true);
  expect(frame.querySelectorAll('.right-rail-ghost-row')).toHaveLength(0);
  expect(frame.querySelector('svg')).not.toBeNull();
});
