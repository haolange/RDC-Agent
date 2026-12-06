// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BlockFrame } from './BlockFrame';
import { PresentationSurfaceContext } from './presentationSurface';

const copyRegionImage = vi.fn(async () => ({ success: true }));

vi.mock('../../hooks/useElectronApi', () => ({ useElectronApi: () => ({ appShell: { copyRegionImage } }) }));
vi.mock('../../hooks/useDesktopShell', () => ({ useDesktopShell: () => true }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key, language: 'en' }) }));

let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (step: FrameRequestCallback) => setTimeout(() => step(0), 0));
  container = document.createElement('div');
  document.body.append(container);
  copyRegionImage.mockClear();
});

afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A scrolling panel 400 px tall inside a taller window, holding one block of the given height. */
function renderBlockInPanel(blockHeight: number) {
  const panel = document.createElement('div');
  panel.style.overflowY = 'auto';
  container.append(panel);
  Object.defineProperty(panel, 'clientWidth', { value: 600 });
  Object.defineProperty(panel, 'clientHeight', { value: 400 });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === panel) return new DOMRect(0, 100, 600, 400);
    return new DOMRect(10, 120, 500, blockHeight);
  });
  HTMLElement.prototype.scrollIntoView = () => undefined;
  const panelRoot = createRoot(panel);
  act(() =>
    panelRoot.render(
      createElement(
        PresentationSurfaceContext.Provider,
        { value: { sessionId: 'session-1', actions: true, compact: false } },
        createElement(BlockFrame, { path: 'sections/0/blocks/0', children: createElement('p', null, 'block') }),
      ),
    ),
  );
  const button = panel.querySelector<HTMLButtonElement>('.ui-copy-button');
  return { button, unmount: () => act(() => panelRoot.unmount()) };
}

it('offers copy as image only while the block fits the panel it is shown in', async () => {
  // Taller than the panel though shorter than the window: unavailable before any click, with the reason as tooltip.
  const tall = renderBlockInPanel(600);
  expect(tall.button?.getAttribute('aria-disabled')).toBe('true');
  expect(tall.button?.dataset.tooltip).toBe('presentation.copyTooTall');
  await act(async () => tall.button?.click());
  expect(copyRegionImage).not.toHaveBeenCalled();
  tall.unmount();

  const fitting = renderBlockInPanel(200);
  expect(fitting.button?.hasAttribute('aria-disabled')).toBe(false);
  await act(async () => {
    fitting.button?.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(copyRegionImage).toHaveBeenCalledWith({ x: 10, y: 120, width: 500, height: 200 });
  fitting.unmount();
});
