// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReadingInTab } from '../lib/workspace';
import { ReadingSheet } from './ReadingSheet';

it('focuses a new reader when the chat trigger disappears but preserves an explicit tab selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const tab = document.createElement('button');
  document.body.append(tab, host);
  const root = createRoot(host);
  const open = async (key: string) => {
    await act(async () => {
      root.render(
        createElement(
          ReadingInTab.Provider,
          { value: true },
          createElement(ReadingSheet, {
            key,
            open: true,
            title: 'Report',
            children: 'Body',
            closeLabel: 'Close',
            onClose: vi.fn(),
          }),
        ),
      );
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };
  try {
    await open('first');
    expect(document.activeElement).toBe(host.querySelector('[role="region"]'));
    tab.focus();
    await open('second');
    expect(document.activeElement).toBe(tab);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    tab.remove();
    vi.unstubAllGlobals();
  }
});
