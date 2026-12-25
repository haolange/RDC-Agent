// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useComposerRequestReserve } from './useComposerRequestReserve';
let reserved: number[] = [];
const Probe = ({ pending }: { pending: boolean }) => {
  const [shell, setShell] = useState<HTMLDivElement | null>(null);
  reserved.push(useComposerRequestReserve(shell));
  return pending ? createElement('div', { ref: setShell, 'data-request': true }) : null;
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 202 } as DOMRect);
  reserved = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('releases an answered request immediately even when another request follows', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (pending: boolean) => act(async () => root.render(createElement(Probe, { pending })));
  try {
    for (const pending of [true, false, true, false]) {
      await render(pending);
      expect(reserved.at(-1)).toBe(pending ? 202 : 0);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
