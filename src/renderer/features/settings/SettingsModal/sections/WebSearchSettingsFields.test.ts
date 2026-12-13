import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { WEB_SEARCH_ENTRY_ID } from '@shared/web-search/webSearchSettings';
import { translate } from '../../../../i18n/messages';
import { checkWebSearchService, listWebSearchKeyIds, saveWebSearchKey } from '../../../../platform/webSearchSettings';
import { useAppSettingsStore } from '../../../../stores/appSettingsStore';
import { WebSearchSettingsFields } from './WebSearchSettingsFields';
import { useWebSearchSettings } from './useWebSearchSettings';
import type { WebSearchCheckResult } from '@shared/types/electron';
import type { WebSearchServiceEntry } from '@shared/types/settings';

vi.mock('../../../../i18n', () => ({
  useI18n: () => ({
    t: (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate('en', key, params),
  }),
}));
vi.mock('../../../../platform/webSearchSettings', () => ({
  listWebSearchKeyIds: vi.fn(),
  saveWebSearchKey: vi.fn(),
  checkWebSearchService: vi.fn(),
}));

const text = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
  translate('en', key, params);

function Harness() {
  const search = useWebSearchSettings();
  return createElement(WebSearchSettingsFields, { search });
}

let host: HTMLDivElement;
let root: Root;
let patches: WebSearchServiceEntry[][];
let order: string[];

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  patches = [];
  order = [];
  vi.mocked(listWebSearchKeyIds).mockResolvedValue([]);
  vi.mocked(saveWebSearchKey).mockImplementation(async () => {
    order.push('key');
    return { hasKey: true };
  });
  // The store's own patch path needs the main process; this one applies the same tooling merge in place.
  useAppSettingsStore.setState({
    patchSettings: vi.fn(async (ops) => {
      for (const op of ops) {
        if (op.op !== 'tooling' || !op.value.webSearch) continue;
        order.push('list');
        patches.push(op.value.webSearch.services);
        const settings = useAppSettingsStore.getState().settings;
        useAppSettingsStore.setState({
          settings: { ...settings, tooling: { ...settings.tooling, webSearch: op.value.webSearch } },
        });
      }
      return useAppSettingsStore.getState().settings;
    }),
  });
  const base = useAppSettingsStore.getState().settings;
  useAppSettingsStore.setState({ settings: { ...base, tooling: { ...base.tooling, webSearch: undefined } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Harness)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const rowNames = () => [...host.querySelectorAll('.settings-web-search-name strong')].map((node) => node.textContent);
const byLabel = (label: string, scope: ParentNode = host) =>
  scope.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
const rowOf = (index: number) => host.querySelectorAll<HTMLElement>('.settings-web-search-row')[index]!;
const click = (node: Element) => act(async () => (node as HTMLElement).click());

it('shows the default rows in their order when nothing was ever edited', () => {
  expect(rowNames()).toEqual(['Exa', 'Parallel', 'Web page search']);
  expect(patches).toEqual([]);
  const up = byLabel(text('settings.agentHandoffMoveUp'), rowOf(0)) as HTMLButtonElement;
  const down = byLabel(text('settings.agentHandoffMoveDown'), rowOf(2)) as HTMLButtonElement;
  expect(up.disabled).toBe(true);
  expect(down.disabled).toBe(true);
});

it('writes the default list with the first edit, and the new order with a move', async () => {
  await click(host.querySelector('[role="switch"]')!);
  expect(patches[0]?.map((entry) => [entry.id, entry.enabled])).toEqual([
    ['exa', false],
    ['parallel', true],
    ['web-page', true],
  ]);
  await click(byLabel(text('settings.agentHandoffMoveDown'), rowOf(0)));
  expect(patches[1]?.map((entry) => entry.id)).toEqual(['parallel', 'exa', 'web-page']);
  expect(rowNames()).toEqual(['Parallel', 'Exa', 'Web page search']);
});

it('adds a service that needs a key only with a key, saving the list before the key', async () => {
  await click(host.querySelector('[data-testid="settings-web-search-add"]')!);
  await click(document.querySelector('[data-testid="settings-web-search-kind"]')!);
  const option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent === 'Tavily')!;
  await click(option);
  const submit = document.querySelector<HTMLButtonElement>('[data-testid="settings-web-search-dialog-submit"]')!;
  expect(submit.disabled).toBe(true);
  const input = document.querySelector<HTMLInputElement>('[data-testid="settings-web-search-key"]')!;
  expect(input.type).toBe('password');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, 'secret');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(submit.disabled).toBe(false);
  await click(submit);
  const added = patches.at(-1)!.at(-1)!;
  expect(added.kind).toBe('tavily');
  expect(added.id).toMatch(WEB_SEARCH_ENTRY_ID);
  expect(vi.mocked(saveWebSearchKey)).toHaveBeenCalledWith(added.id, 'secret');
  expect(order).toEqual(['list', 'key']);
  expect(document.querySelector('[data-testid="settings-web-search-dialog"]')).toBeNull();
  expect(input.value).toBe('secret');
  expect(host.textContent).not.toContain('secret');
});

it('runs one check per row at a time and drops an answer that lands after its row was deleted', async () => {
  let finish!: (result: WebSearchCheckResult) => void;
  vi.mocked(checkWebSearchService).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const check = () => host.querySelector<HTMLButtonElement>('[data-testid="settings-web-search-check-parallel"]')!;
  await click(check());
  expect(check().disabled).toBe(true);
  expect(check().getAttribute('aria-busy')).toBe('true');
  await click(check());
  expect(vi.mocked(checkWebSearchService)).toHaveBeenCalledTimes(1);
  // Another row stays usable while this one waits.
  const otherCheck = host.querySelector<HTMLButtonElement>('[data-testid="settings-web-search-check-exa"]')!;
  expect(otherCheck.disabled).toBe(false);

  await click(byLabel(text('app.moreActions'), rowOf(1)));
  const remove = [...document.querySelectorAll('[role="menuitem"]')].find(
    (node) => node.textContent === text('settings.webSearchDelete'),
  )!;
  await click(remove);
  expect(rowNames()).toEqual(['Exa', 'Web page search']);
  await act(async () => finish({ outcome: 'answered', resultCount: 3 }));
  expect(host.textContent).not.toContain(text('settings.webSearchCheckAnswered'));
});

it('shows a finished check on its row, with the technical detail only behind copy', async () => {
  vi.mocked(checkWebSearchService).mockResolvedValue({
    outcome: 'rate_limited',
    detail: 'HTTP 429 from upstream',
    resultCount: 0,
  });
  await click(host.querySelector('[data-testid="settings-web-search-check-exa"]')!);
  expect(rowOf(0).textContent).toContain(text('settings.webSearchCheckRateLimited'));
  expect(host.textContent).not.toContain('429');
});

it('words a failed key save for a person', async () => {
  vi.mocked(saveWebSearchKey).mockRejectedValue(new AppError('SECRET_STORAGE_UNAVAILABLE', 'keychain locked'));
  await click(host.querySelector('[data-testid="settings-web-search-add"]')!);
  await click(document.querySelector('[data-testid="settings-web-search-kind"]')!);
  await click([...document.querySelectorAll('[role="option"]')].find((node) => node.textContent === 'Brave Search')!);
  const input = document.querySelector<HTMLInputElement>('[data-testid="settings-web-search-key"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'k');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(document.querySelector('[data-testid="settings-web-search-dialog-submit"]')!);
  const error = host.querySelector('[data-testid="settings-web-search-row-error"]');
  expect(error?.textContent).toContain(text('errors.SECRET_STORAGE_UNAVAILABLE'));
  expect(error?.textContent).not.toContain('keychain');
});
