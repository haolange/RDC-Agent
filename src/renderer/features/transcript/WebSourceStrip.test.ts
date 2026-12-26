// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WebPillStrip, WebSite } from './WorkProcessWebParts';
import type { WorkProcessWebPage } from './workProcessTypes';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const page: WorkProcessWebPage = {
  domain: 'example.org',
  url: 'https://example.org/a',
  title: 'Long page title',
  state: 'done',
};

it('keeps titles out of the strip, marks only the failed source and distinguishes drag from click', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let measure: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(fn: () => void) {
        measure = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(WebPillStrip, {
          pages: [page, { ...page, url: 'https://example.org/b', state: 'failed', failure: 'Empty response' }],
        }),
      ),
    );
    const strip = host.querySelector<HTMLElement>('[data-testid="work-process-web-pills"]')!;
    const [first, second] = host.querySelectorAll('a');
    expect(first.textContent).not.toContain(page.title);
    expect(first.textContent).toContain(page.domain);
    expect(first.getAttribute('data-tooltip')).toContain(page.title);
    expect(second.getAttribute('data-tooltip')).toContain('Empty response');
    expect(host.querySelectorAll('.is-failed')).toHaveLength(1);
    Object.defineProperties(strip, {
      clientWidth: { value: 120 },
      scrollWidth: { value: 240, configurable: true },
      setPointerCapture: { value: vi.fn() },
    });
    act(() => measure());
    expect(strip.dataset.fade).toBe('end');
    const pointer = (type: string, clientX: number) =>
      act(() => {
        first.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 3,
            pointerType: 'mouse',
            clientX,
            button: 0,
            buttons: type === 'pointerup' ? 0 : 1,
          }),
        );
      });
    const clicked = vi.fn();
    first.addEventListener('click', (e) => {
      e.preventDefault();
      clicked();
    });
    function click() {
      first.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    }
    pointer('pointerdown', 96);
    pointer('pointermove', 34);
    pointer('pointerup', 34);
    click();
    expect(strip.scrollLeft).toBe(62);
    act(() => {
      strip.dispatchEvent(new Event('scroll'));
    });
    expect(strip.dataset.fade).toBe('both');
    expect(clicked).not.toHaveBeenCalled();
    pointer('pointerdown', 34);
    pointer('pointermove', 32);
    pointer('pointerup', 32);
    click();
    expect(clicked).toHaveBeenCalledOnce();
    strip.scrollLeft = 119.75;
    act(() => {
      strip.dispatchEvent(new Event('scroll'));
    });
    expect(strip.dataset.fade).toBe('start');
    Object.defineProperty(strip, 'scrollWidth', { value: 120 });
    strip.scrollLeft = 0;
    act(() => measure());
    expect(strip.dataset.fade).toBe('none');
    await act(async () => root.render(createElement(WebSite, { page })));
    expect(host.textContent).toBe(page.domain);
    expect(host.querySelector('a')?.href).toBe(page.url);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
