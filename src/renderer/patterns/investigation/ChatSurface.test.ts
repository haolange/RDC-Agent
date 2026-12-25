// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MarkdownSourceProvider } from '../Markdown/markdownSources';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { ComposerRequestContext, type ComposerRequest } from '../composerRequestContext';
import { InvestigationReaderContext } from './investigationReaderContext';
import type { ChatSurfaceReadResult } from '@shared/types/investigationVisualReport';

const data = vi.hoisted(() => ({ readSurface: vi.fn() }));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { investigation: { readSurface: data.readSurface, read: vi.fn() } };
  return { useElectronApi: () => api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
    language: 'en',
  }),
}));
vi.mock('../Markdown/markdownHighlight', () => ({ MARKDOWN_LANGUAGES: {}, MARKDOWN_LANGUAGE_ALIASES: {} }));
vi.mock('katex/dist/katex.min.css', () => ({}));

const linkNamed = (letter: string) => `session://surfaces/${letter.repeat(16)}.json#sha256:${letter.repeat(64)}`;
const RECORD = `session://investigation/records/report-1.json#sha256:${'c'.repeat(64)}`;

const resolved: ChatSurfaceReadResult = {
  ok: true,
  surface: {
    kind: 'chat',
    root: 'answer',
    nodes: {
      answer: { type: 'stack', children: ['words', 'next'] },
      words: { type: 'text', markdown: `Halved, see [the report](${RECORD}).`, values: {} },
      next: { type: 'actions', items: [{ label: 'Try cascades', action: { type: 'ask', prompt: 'Try 2 cascades' } }] },
    },
  },
};

let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.readSurface.mockReset();
  data.readSurface.mockResolvedValue(resolved);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function render(content: string, options: { streaming?: boolean; request?: ComposerRequest | null } = {}) {
  const tree = createElement(InvestigationReaderContext.Provider, {
    value: () => undefined,
    children: createElement(ComposerRequestContext.Provider, {
      value: options.request ?? null,
      children: createElement(MarkdownSourceProvider, {
        sources: [],
        sessionId: 'session-a',
        children: createElement(MessageMarkdown, { content, deferHeavyPlugins: options.streaming ?? false }),
      }),
    }),
  });
  if (!root) {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(tree));
}

const surfaces = () => document.querySelectorAll('[data-testid="chat-surface"]');

it('shows a lone surface link once its block is complete, while the answer still streams', async () => {
  const link = linkNamed('a');
  await render(`Measured it.\n\n[Interface](${link})`, { streaming: true });
  expect(surfaces()).toHaveLength(0);
  expect(data.readSurface).not.toHaveBeenCalled();

  await render(`Measured it.\n\n[Interface](${link})\n\nNext`, { streaming: true });
  expect(data.readSurface).toHaveBeenCalledWith({ sessionId: 'session-a', link });
  const [surface] = surfaces();
  expect(surface!.classList.contains('is-entering')).toBe(true);
  // Its prose is the answer's own Markdown: the record link inside it stays a chip.
  expect(surface!.querySelector(`a.markdown-local-chip[href="${RECORD}"]`)).not.toBeNull();
});

it('keeps a surface link inside a sentence as its text and reads nothing', async () => {
  await render(`The [interface](${linkNamed('b')}) shows it.`);
  expect(surfaces()).toHaveLength(0);
  expect(document.body.textContent).toBe('The interface shows it.');
  expect(data.readSurface).not.toHaveBeenCalled();
});

it('shows a remounted surface from what it read before, standing still', async () => {
  const content = `[Interface](${linkNamed('d')})`;
  await render(content);
  expect(data.readSurface).toHaveBeenCalledTimes(1);
  act(() => root?.unmount());
  root = null;

  await render(content);
  expect(data.readSurface).toHaveBeenCalledTimes(1);
  expect(surfaces()[0]!.classList.contains('is-entering')).toBe(false);
});

it('asks through the Composer, and not while a turn runs', async () => {
  const send = vi.fn().mockResolvedValue({ status: 'accepted' });
  const content = `[Interface](${linkNamed('e')})`;
  await render(content, { request: { busy: true, missionProfile: false, send } });
  const ask = () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'Try cascades')!;
  expect(ask().disabled).toBe(true);

  await render(content, { request: { busy: false, missionProfile: false, send } });
  await act(async () => ask().click());
  expect(send).toHaveBeenCalledWith('session-a', 'Try 2 cascades');
});

it('holds an ask for General while a Mission is selected', async () => {
  const send = vi.fn().mockResolvedValue({ status: 'accepted' });
  const content = `[Interface](${linkNamed('c')})`;
  await render(content, { request: { busy: false, missionProfile: true, send } });
  const ask = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Try cascades')!;
  expect(ask.disabled).toBe(true);
  expect(document.body.textContent).toContain('presentation.askNeedsGeneral');
  await act(async () => ask.click());
  expect(send).not.toHaveBeenCalled();
});

it('names an interface whose bytes changed instead of showing it', async () => {
  data.readSurface.mockResolvedValue({
    ok: false,
    status: 'hash-mismatch',
    errorCode: 'ARTIFACT_HASH_MISMATCH',
    error: 'changed',
  });
  await render(`[Interface](${linkNamed('f')})`);
  expect(surfaces()).toHaveLength(0);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('presentation.surfaceChanged');
});

it('hides a truncated surface destination without resolving a partial hash', async () => {
  await render('[Bandwidth](' + linkNamed('e').slice(0, -8) + '?');
  expect(document.body.textContent).toContain('presentation.surfaceUnreadable');
  expect(document.body.textContent).not.toContain('session://');
  expect(data.readSurface).not.toHaveBeenCalled();
});
