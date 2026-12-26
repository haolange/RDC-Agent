// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachWorkspace, useWorkspaceStore } from '../stores/workspaceStore';
import { WorkspaceTabs } from './WorkspaceTabs';

const first = { kind: 'document', path: 'One.md' } as const;
const second = { kind: 'document', path: 'Two.md' } as const;
const entry = () => useWorkspaceStore.getState().current!;
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
let detach: () => void;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  detach = attachWorkspace(
    'session',
    {
      readWorkspace: async () => ({ workspace: null, attachments: [] }),
      saveWorkspace: async () => {},
    },
    (error) => {
      throw error;
    },
  );
  await act(async () => root.render(createElement(WorkspaceTabs, { actions: entry().actions })));
});

afterEach(() => {
  act(() => root.unmount());
  detach();
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('closes immediately and only retains the vacant slot until its exit ends', () => {
  const { actions } = entry();
  act(() => {
    actions.open(first);
    actions.open(second);
  });
  const tab = host.querySelector<HTMLElement>('[aria-selected=true]')!;
  act(() => tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })));
  expect(entry().value.tabs).toEqual([first]);
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(2);
  const leaving = host.querySelector<HTMLElement>('.is-leaving')!;
  expect(leaving.getAttribute('aria-hidden')).toBe('true');
  act(() => leaving.dispatchEvent(new Event('animationend', { bubbles: true })));
  expect(host.querySelector('.is-leaving')).toBeNull();
  expect(host.querySelector('[aria-selected=true]')?.textContent).toContain('One.md');
});

it('preserves a reopened tab and skips the exit slot with reduced motion', () => {
  const { actions } = entry();
  act(() => {
    actions.open(first);
    actions.open(second);
  });
  act(() => actions.close());
  act(() => actions.open(second));
  expect(host.querySelector('.is-leaving')).toBeNull();
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(3);
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  act(() => actions.close());
  expect(host.querySelector('.is-leaving')).toBeNull();
  act(() => actions.close());
  expect(host.querySelector('.workspace-bar')).toBeNull();
});

it('collapses the last strip to zero while focus returns to the composer immediately', () => {
  const { actions } = entry();
  act(() => actions.open(first));
  const chat = document.createElement('div');
  const composer = document.createElement('textarea');
  chat.className = 'workspace-chat';
  chat.append(composer);
  document.body.append(chat);
  try {
    const frame = host.querySelector<HTMLElement>('.ui-reveal')!;
    const layer = frame.querySelector<HTMLElement>('.ui-reveal-layer')!;
    frame.style.setProperty('--duration-base', '240ms');
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 41));
    const resize = { cancel: vi.fn(), onfinish: null as (() => void) | null };
    const measure = vi.fn(() => resize);
    Object.defineProperty(frame, 'animate', { value: measure });
    Object.defineProperty(layer, 'animate', { value: () => ({ cancel: vi.fn() }) });
    host.querySelector<HTMLElement>('[aria-selected=true]')!.focus();
    act(() => actions.close());
    expect(entry().value.tabs).toHaveLength(0);
    expect(document.activeElement).toBe(composer);
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(frame.isConnected).toBe(true);
    expect(measure).toHaveBeenCalledWith(
      [expect.objectContaining({ height: '41px' }), expect.objectContaining({ height: '0px' })],
      expect.objectContaining({ duration: 240 }),
    );
    act(() => resize.onfinish?.());
    expect(frame.isConnected).toBe(false);
  } finally {
    chat.remove();
  }
});
