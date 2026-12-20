import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { TaskStatusMarker } from './index';
import type { TaskDisplayState } from '@shared/types/conversation';

const STATES: TaskDisplayState[] = ['pending', 'in_progress', 'partial', 'blocked', 'completed', 'cancelled', 'failed'];

const render = (props: Parameters<typeof TaskStatusMarker>[0]) => {
  const html = renderToStaticMarkup(createElement(TaskStatusMarker, props));
  return new DOMParser().parseFromString(html, 'text/html').body.firstElementChild!;
};

it('draws one glyph per state and names the state for assistive tech', () => {
  for (const status of STATES) {
    const marker = render({ status, label: `state ${status}` });
    expect(marker.classList.contains(`is-${status.replace('_', '-')}`)).toBe(true);
    expect(marker.getAttribute('role')).toBe('img');
    expect(marker.getAttribute('aria-label')).toBe(`state ${status}`);
    expect(marker.querySelector('svg')).not.toBeNull();
    expect(marker.classList.contains('is-numbered')).toBe(false);
  }
});

it('becomes a numbered node when given the Task number, keeping the state class and the label', () => {
  const marker = render({ status: 'blocked', label: 'Blocked', number: 12 });
  expect([...marker.classList]).toEqual(expect.arrayContaining(['is-numbered', 'is-blocked', 'is-size-md']));
  expect(marker.querySelector('svg')).toBeNull();
  expect(marker.querySelector('.task-status-marker-number')?.textContent).toBe('12');
  // The number is drawing; the label carries the state, and the row around it names the Task.
  expect(marker.querySelector('.task-status-marker-number')?.getAttribute('aria-hidden')).toBe('true');
  expect(marker.getAttribute('aria-label')).toBe('Blocked');
});
