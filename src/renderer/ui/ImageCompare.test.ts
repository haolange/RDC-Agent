// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImageCompare } from './ImageCompare';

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

const render = (variant: 'knowledge' | 'full' = 'full') =>
  act(async () =>
    root.render(
      createElement(ImageCompare, {
        title: 'Hair',
        variant,
        before: { label: 'Baseline', src: 'blob:before' },
        after: { label: 'Variant', src: 'blob:after' },
      }),
    ),
  );

/** Reports the natural size an image decoded at, as the browser does on load. */
const loadAt = async (image: HTMLImageElement, width: number, height: number) => {
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(image, 'naturalHeight', { configurable: true, value: height });
  await act(async () => image.dispatchEvent(new Event('load')));
};

it('moves the wipe divider with the arrow keys, Shift for a larger step, and Home and End to the ends', async () => {
  await render();
  const divider = host.querySelector<HTMLElement>('[role="slider"]')!;
  const press = (key: string, shiftKey = false) =>
    act(async () => divider.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true })));
  expect(divider.getAttribute('aria-valuenow')).toBe('50');
  await press('ArrowRight');
  expect(divider.getAttribute('aria-valuenow')).toBe('52');
  await press('ArrowLeft', true);
  expect(divider.getAttribute('aria-valuenow')).toBe('42');
  await press('End');
  expect(divider.getAttribute('aria-valuenow')).toBe('100');
  await press('Home');
  expect(divider.getAttribute('aria-valuenow')).toBe('0');
});

it('drops the wipe for side by side, and says why, once the two images decode at different sizes', async () => {
  await render();
  const [before, after] = [...host.querySelectorAll<HTMLImageElement>('img')];
  await loadAt(before!, 1920, 1080);
  await loadAt(after!, 1280, 720);
  expect(host.querySelector('[role="slider"]')).toBeNull();
  expect(host.querySelectorAll('.ui-image-compare-cell')).toHaveLength(2);
  expect(host.querySelector('.ui-image-compare-note')).not.toBeNull();
});

it('aligns a one-column knowledge crop and preserves the wipe through a side-by-side inspection', async () => {
  await render('knowledge');
  const [before, after] = host.querySelectorAll('img');
  await loadAt(before!, 708, 1261);
  await loadAt(after!, 709, 1261);
  const divider = () => host.querySelector<HTMLElement>('[role=slider]');
  await act(async () => divider()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  const tabs = host.querySelectorAll<HTMLButtonElement>('[role=tab]');
  await act(async () => tabs[1]!.click());
  expect(divider()).toBeNull();
  expect(host.querySelectorAll('.ui-image-compare-cell')).toHaveLength(2);
  await act(async () => tabs[0]!.click());
  expect(divider()?.getAttribute('aria-valuenow')).toBe('52');
});

it('never crops one pixel of a measured comparison', async () => {
  await render();
  const [before, after] = host.querySelectorAll('img');
  await loadAt(before!, 708, 1261);
  await loadAt(after!, 709, 1261);
  expect(host.querySelector('[role=slider]')).toBeNull();
});
