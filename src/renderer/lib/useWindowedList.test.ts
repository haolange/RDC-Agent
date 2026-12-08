// @vitest-environment happy-dom
import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { anchorCorrection, useWindowedList, windowOffsets } from './useWindowedList';

it('positions rows using measured heights and the estimate for the rest', () => {
  expect(windowOffsets(['a', 'b', 'c'], new Map([['b', 640]]), 160)).toEqual([0, 160, 800, 960]);
});

it('leaves a scroll in flight alone: rows changing above the view resize the top spacer, not the scroller', () => {
  expect(anchorCorrection(120, 500, true)).toEqual({ spacerShift: -120, scrollBy: 0 });
  expect(anchorCorrection(-60, 40, true)).toEqual({ spacerShift: 60, scrollBy: 0 });
  // What the spacer cannot take still moves the scroller, and at rest the scroller takes it all.
  expect(anchorCorrection(120, 80, true)).toEqual({ spacerShift: -80, scrollBy: 40 });
  expect(anchorCorrection(120, 500, false)).toEqual({ spacerShift: 0, scrollBy: 120 });
});

function Rows({ keys, scroller }: { keys: string[]; scroller: HTMLElement }) {
  const { listRef, range } = useWindowedList<HTMLDivElement>({
    keys,
    enabled: true,
    estimate: 100,
    overscan: 0,
    initialCount: 3,
    scrollerOf: () => scroller,
    spacerClassName: 'spacer',
  });
  return React.createElement(
    'div',
    { ref: listRef },
    keys.slice(range.start, range.end).map((key) => React.createElement('div', { key, 'data-row': key })),
  );
}

it('mounts a row appended at the bottom in the same commit, before any paint', () => {
  const scroller = document.createElement('div');
  document.body.append(scroller);
  Object.defineProperty(scroller, 'clientHeight', { value: 300 });
  const host = document.createElement('div');
  scroller.append(host);
  // The list sits at the scroller's top; scrolling moves it up by scrollTop, as a browser lays it out.
  const listTop = () => -scroller.scrollTop;
  const root = createRoot(host);
  const keys = Array.from({ length: 10 }, (_, index) => `row-${index}`);
  try {
    flushSync(() => root.render(React.createElement(Rows, { keys, scroller })));
    host.firstElementChild!.getBoundingClientRect = () => ({ top: listTop() }) as DOMRect;
    scroller.scrollTop = 700; // pinned to the bottom of ten 100px rows
    flushSync(() => root.render(React.createElement(Rows, { keys: [...keys], scroller })));
    flushSync(() => root.render(React.createElement(Rows, { keys: [...keys, 'row-10'], scroller })));
    // flushSync runs layout effects and the renders they schedule, not passive effects.
    expect(host.querySelector('[data-row="row-10"]')).not.toBeNull();
  } finally {
    flushSync(() => root.unmount());
    scroller.remove();
  }
});

it('prunes stale cached row heights when keys switch to another session', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const scroller = document.createElement('div');
  document.body.append(scroller);
  Object.defineProperty(scroller, 'clientHeight', { value: 300 });
  const host = document.createElement('div');
  scroller.append(host);
  const root = createRoot(host);

  const resizeCallbacks: ResizeObserverCallback[] = [];
  const origResizeObserver = globalThis.ResizeObserver;
  Object.assign(globalThis, {
    ResizeObserver: class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

  const rowOffsetRef: { current: ((index: number) => number) | null } = { current: null };
  function MeasuredRows({ keys }: { keys: string[] }) {
    const { listRef, range, rowOffset } = useWindowedList<HTMLDivElement>({
      keys,
      enabled: true,
      estimate: 100,
      overscan: 0,
      initialCount: 2,
      scrollerOf: () => scroller,
      spacerClassName: 'spacer',
    });
    rowOffsetRef.current = rowOffset;
    return React.createElement(
      'div',
      { ref: listRef },
      keys.slice(range.start, range.end).map((key) => React.createElement('div', { key, 'data-row': key })),
    );
  }

  try {
    await act(async () => root.render(React.createElement(MeasuredRows, { keys: ['a-0', 'a-1', 'a-2'] })));
    const firstRow = host.querySelector('[data-row="a-0"]');
    if (firstRow) {
      await act(async () => {
        for (const cb of resizeCallbacks) {
          cb(
            [
              {
                target: firstRow,
                borderBoxSize: [{ blockSize: 250, inlineSize: 100 }],
              } as unknown as ResizeObserverEntry,
            ],
            {} as ResizeObserver,
          );
        }
      });
    }
    expect(rowOffsetRef.current?.(1)).toBe(250);
    await act(async () => root.render(React.createElement(MeasuredRows, { keys: ['b-0', 'b-1', 'b-2'] })));
    expect(rowOffsetRef.current?.(1)).toBe(100);
    await act(async () => root.render(React.createElement(MeasuredRows, { keys: ['a-0', 'a-1', 'a-2'] })));
    expect(rowOffsetRef.current?.(1)).toBe(100);
  } finally {
    await act(async () => root.unmount());
    scroller.remove();
    Object.assign(globalThis, { ResizeObserver: origResizeObserver });
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
