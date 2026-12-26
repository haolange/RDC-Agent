// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Reveal } from './Reveal';

it('retains the outgoing layer, reverses at its current height and retires only the losing layer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (open: boolean) =>
    act(async () =>
      root.render(createElement(Reveal, { open, preview: 'excerpt', children: open ? 'verified body' : 'discarded' })),
    );
  const animations: { frames: Keyframe[]; cancel: () => void; onfinish: (() => void) | null }[] = [];
  const animate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value: (frames: Keyframe[]) => {
      const item = { frames, onfinish: null, cancel: vi.fn() };
      animations.push(item);
      return item;
    },
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(
      0,
      0,
      200,
      this.classList.contains('ui-reveal') ? 72 : this.textContent === 'excerpt' ? 40 : 156,
    );
  });
  try {
    await render(false);
    const frame = host.firstElementChild as HTMLElement;
    frame.style.setProperty('--duration-base', '180ms');
    frame.style.setProperty('--duration-slow', '240ms');
    expect(animations).toHaveLength(0);
    await render(true);
    expect(animations).toHaveLength(1);
    const first = animations.at(-1)!;
    expect(first.frames.map((f) => f.height)).toEqual(['40px', '156px']);
    expect(host.querySelector('[aria-hidden="true"]')?.textContent).toBe('excerpt');
    await render(false);
    expect(first.cancel).toHaveBeenCalled();
    expect(first.onfinish).toBeNull();
    expect(host.querySelector('[aria-hidden="true"]')?.textContent).toBe('verified body');
    expect(animations[1]!.frames.map((f) => f.opacity)).toEqual([0, 1]);
    expect(animations[2]!.frames.map((f) => f.opacity)).toEqual([1, 0]);
    const reverse = animations.at(-1)!;
    expect(reverse.frames.map((f) => f.height)).toEqual(['72px', '40px']);
    await act(async () => reverse.onfinish?.());
    expect(host.textContent).toBe('excerpt');
    const count = animations.length;
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await render(true);
    expect(animations).toHaveLength(count);
    expect(host.textContent).toBe('verified body');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (animate) Object.defineProperty(HTMLElement.prototype, 'animate', animate);
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
