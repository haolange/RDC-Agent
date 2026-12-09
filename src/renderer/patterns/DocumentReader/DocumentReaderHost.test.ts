// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AppError } from '@shared/errors/appError';
import { MarkdownLink } from '../Markdown/MarkdownLink';
import { MarkdownSourceProvider } from '../Markdown/markdownSources';
import { DocumentReaderHost } from './DocumentReaderHost';

vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) => select({ currentSessionId: 'reader-session' }),
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it('shows a readable error for an invalid document link and retries from the same sheet', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const readDocument = vi.fn().mockRejectedValue(new AppError('DOCUMENT_NOT_FOUND'));
  vi.stubGlobal('electronAPI', { conversation: { readDocument } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    const path = 'screens/Capture 100%.md';
    await act(async () =>
      root.render(
        createElement(DocumentReaderHost, {
          children: createElement(MarkdownSourceProvider, {
            sessionId: 'reader-session',
            sources: [],
            children: createElement(MarkdownLink, { href: path, children: 'Open document' }),
          }),
        }),
      ),
    );
    await act(async () => host.querySelector('button')!.click());
    const sheet = document.querySelector<HTMLElement>('[data-testid="document-reader"]');
    expect(sheet?.querySelector('h2')?.textContent).toBe('Capture 100%.md');
    expect(sheet?.querySelector('[role="alert"]')).not.toBeNull();
    expect(readDocument).toHaveBeenCalledWith({ sessionId: 'reader-session', path });
    const retry = sheet?.querySelector<HTMLButtonElement>('[role="alert"] button');
    await act(async () => retry!.click());
    expect(readDocument).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
