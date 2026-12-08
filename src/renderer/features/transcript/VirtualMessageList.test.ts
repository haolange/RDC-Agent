// @vitest-environment happy-dom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { conversationTurnIds } from '@shared/conversation/conversationTurnIds';
import { VirtualMessageList } from './VirtualMessageList';
import type { ConversationMessage } from '@shared/types/conversation';

it("keeps a request's row in place when main's message for it arrives under the same id", async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const { assistantMessageId } = conversationTurnIds('request-1');
  const row = (content: string) =>
    ({ id: assistantMessageId, requestId: 'request-1', role: 'assistant', content }) as ConversationMessage;
  const render = (message: ConversationMessage) =>
    act(async () =>
      root.render(
        createElement(VirtualMessageList, {
          messages: [message],
          renderMessage: (entry) => createElement('span', { 'data-message-id': entry.id }, entry.content),
        }),
      ),
    );
  try {
    await render(row(''));
    const item = host.querySelector('li');
    await render(row('Answer'));
    expect(host.querySelector('li')).toBe(item);
    expect(host.querySelector(`[data-message-id="${assistantMessageId}"]`)?.textContent).toBe('Answer');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('renders short state samples and windows a long conversation while releasing listeners and observers', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const observers: { disconnected: boolean }[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      disconnected = false;
      constructor() {
        observers.push(this);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
    },
  );
  const host = document.createElement('div');
  host.className = 'chat-messages';
  document.body.append(host);
  Object.defineProperty(host, 'clientHeight', { value: 320 });
  const root = createRoot(host);
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const messages = Array.from({ length: 100 }, (_, index) => ({
    id: `message-${index}`,
    role: index % 2 ? 'assistant' : 'user',
    status: index % 3 === 0 ? 'error' : 'complete',
    content: `Message ${index}`,
  })) as ConversationMessage[];
  messages[75] = {
    ...messages[75],
    projectId: 'project',
    sessionId: 'session',
    workTrace: {
      blocks: [
        { toolCalls: [{ id: 'tool-target', planReview: { planId: 'plan', revision: 1, hash: 'a'.repeat(64) } }] },
      ],
    },
  } as ConversationMessage;
  const render = (items: ConversationMessage[]) =>
    act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(VirtualMessageList, {
            messages: items,
            estimateHeight: 160,
            overscan: 2,
            renderMessage: (message) => createElement('span', { 'data-message-id': message.id }, message.content),
          }),
        ),
      ),
    );
  try {
    await render(messages.slice(0, 3));
    expect(host.querySelector('ol')?.dataset.virtualized).toBe('false');
    expect(host.querySelectorAll('[data-message-id]')).toHaveLength(3);
    expect(host.querySelector('[data-message-status="error"]')).not.toBeNull();
    await render(messages);
    const list = host.querySelector('ol')!;
    vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => ({ top: -host.scrollTop }) as DOMRect);
    host.scrollTop = 8000;
    await act(async () => host.dispatchEvent(new Event('scroll')));
    expect(list.dataset.virtualized).toBe('true');
    expect(host.querySelectorAll('[data-message-id]')).toHaveLength(7);
    expect(host.querySelector('[data-message-id="message-50"]')).not.toBeNull();
    expect(host.querySelector('[data-message-id="message-0"]')).toBeNull();
    await render(messages.slice(0, 2));
    expect(host.querySelectorAll('[data-message-id]')).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    expect(observers.every((observer) => observer.disconnected)).toBe(true);
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('virtualizes heavy transcripts below the message count threshold using content and tool weight', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const heavyMessages = Array.from({ length: 6 }, (_, index) => ({
    id: `heavy-${index}`,
    role: 'assistant',
    status: 'complete',
    content: 'x'.repeat(4_500),
  })) as ConversationMessage[];
  try {
    act(() => {
      root.render(
        createElement(VirtualMessageList, {
          messages: heavyMessages,
          renderMessage: (entry) => createElement('span', { 'data-message-id': entry.id }, entry.id),
        }),
      );
    });
    expect(host.querySelector('ol')?.dataset.virtualized).toBe('true');
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
