// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UserInputRequestPanel } from './UserInputRequestPanel';

const locale = vi.hoisted(() => ({ language: 'en' }));
vi.mock('../../stores/appSettingsStore', () => ({
  useAppSettingsStore: (selector: (state: unknown) => unknown) => selector({ settings: { appearance: locale } }),
}));

const request = {
  sessionId: 's',
  turnId: 't',
  toolCallId: 'ask',
  questions: [{ questionId: 'q', header: 'Replay', prompt: 'Reopen the capture?', options: [], allowFreeform: true }],
};

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => vi.unstubAllGlobals());

it('stops the waiting turn from the question card without answering it', async () => {
  const onStop = vi.fn(async () => {});
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(UserInputRequestPanel, { request, onStop, stopPending: false }));
  });
  const stop = host.querySelector<HTMLButtonElement>('button[aria-label="Stop current request"]');
  await act(async () => stop?.click());
  expect(onStop).toHaveBeenCalledOnce();

  // While main has not answered the Stop, the card cannot stop again.
  await act(async () => {
    root.render(createElement(UserInputRequestPanel, { request, onStop, stopPending: true }));
  });
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Stop current request"]')?.disabled).toBe(true);
  act(() => root.unmount());
});
