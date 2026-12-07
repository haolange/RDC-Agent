// @vitest-environment happy-dom
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PageStack } from './PageStack';

interface Page {
  key: string;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const scrollerRef = createRef<HTMLDivElement>();

const render = (stack: readonly Page[]) =>
  act(async () =>
    root.render(
      createElement(
        'div',
        { ref: scrollerRef },
        createElement(PageStack<Page>, {
          stack,
          scrollerRef,
          renderPage: (page) => createElement('p', { className: 'page' }, page.key),
        }),
      ),
    ),
  );
const pageOf = (key: string) =>
  [...host.querySelectorAll<HTMLElement>('.ui-page-stack-page')].find((page) => page.textContent === key);
const scrollTo = (top: number) =>
  act(async () => {
    scrollerRef.current!.scrollTop = top;
    scrollerRef.current!.dispatchEvent(new Event('scroll'));
  });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('slides a pushed page in over the one below, and plays a popped page out before dropping it', async () => {
  const root: Page = { key: 'root' };
  const detail: Page = { key: 'detail' };
  await render([root]);

  await render([root, detail]);

  expect(host.querySelector('.ui-page-stack')!.getAttribute('data-direction')).toBe('push');
  expect(pageOf('detail')!.classList.contains('is-entering')).toBe(true);
  expect(pageOf('root')!.classList.contains('is-leaving')).toBe(true);
  expect(pageOf('root')!.hasAttribute('inert')).toBe(true);
  await act(async () => pageOf('detail')!.dispatchEvent(new Event('animationend')));
  expect(pageOf('root')!.hidden).toBe(true);
  expect(pageOf('root')!.hasAttribute('inert')).toBe(false);

  await render([root]);

  expect(host.querySelector('.ui-page-stack')!.getAttribute('data-direction')).toBe('pop');
  expect(pageOf('detail')!.classList.contains('is-leaving')).toBe(true);
  expect(pageOf('root')!.hidden).toBe(false);
  await act(async () => pageOf('root')!.dispatchEvent(new Event('animationend')));
  expect(pageOf('detail')).toBeUndefined();
});

it('starts a pushed page at the top and finds a page gone back to where it was left', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query }));
  const root: Page = { key: 'root' };
  await render([root]);
  await scrollTo(240);

  await render([root, { key: 'detail:1' }]);
  expect(scrollerRef.current!.scrollTop).toBe(0);
  await scrollTo(80);

  await render([root]);
  expect(scrollerRef.current!.scrollTop).toBe(240);

  // A later page at the same depth is a new page: it does not inherit the scroll of the one popped before it.
  await render([root, { key: 'detail:1' }]);
  expect(scrollerRef.current!.scrollTop).toBe(0);
});
