// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { attachWorkspace, useWorkspaceStore } from '../stores/workspaceStore';
import { useReadingPosition } from './useReadingPosition';

it('animates page changes within a session and keeps the composer still on session changes', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const pane = document.createElement('div');
  const chat = document.createElement('div');
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  Object.assign(pane, { animate });
  Object.assign(chat, { animate });
  const group = document.createElement('div');
  group.append(pane, chat);
  const api = {
    readWorkspace: async () => ({ workspace: null, attachments: [] }),
    saveWorkspace: async () => {},
  };
  function Reader() {
    useReadingPosition(pane);
    return null;
  }
  let detach = attachWorkspace('one', api, vi.fn());
  try {
    await act(async () => root.render(createElement(Reader)));
    expect(animate).not.toHaveBeenCalled();
    const actions = useWorkspaceStore.getState().current!.actions;
    act(() => actions.open({ kind: 'document', path: 'Example.md' }));
    expect(animate).toHaveBeenCalledTimes(1);
    act(() => actions.select('chat'));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenCalledTimes(2);
    await act(async () => {
      detach();
      detach = attachWorkspace('two', api, vi.fn());
    });
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(animate).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    detach();
  }
});
