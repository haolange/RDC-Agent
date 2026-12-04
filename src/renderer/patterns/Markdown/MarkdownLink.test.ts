import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DocumentReaderContext, type DocumentRequest } from '../DocumentReader/documentReaderContext';
import { MarkdownLink } from './MarkdownLink';
import { MarkdownSourceProvider } from './markdownSources';

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../investigation/InvestigationPreview', () => ({ InvestigationPreview: () => null }));

afterEach(() => {
  document.body.innerHTML = '';
});

async function render(children: ReactNode, documentPath: string | null = null) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const opened: DocumentRequest[] = [];
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(DocumentReaderContext.Provider, {
        value: (request: DocumentRequest) => opened.push(request),
        children: createElement(MarkdownSourceProvider, {
          sources: [],
          sessionId: 'session-a',
          documentPath,
          children,
        }),
      }),
    ),
  );
  return { host, opened, unmount: () => act(async () => root.unmount()) };
}

it('opens a project document link in the reader from a chip, and leaves a file it cannot open as text', async () => {
  const { host, opened, unmount } = await render([
    createElement(MarkdownLink, { key: 'doc', href: 'images/notes.md', children: '对比说明' }),
    createElement(MarkdownLink, { key: 'rdc', href: 'captures/frame.rdc', children: 'capture' }),
  ]);
  const chip = host.querySelector<HTMLElement>('.markdown-local-chip')!;
  expect(chip.textContent).toBe('对比说明');
  expect(host.querySelectorAll('.markdown-local-chip')).toHaveLength(1);
  expect(host.querySelector('a')).toBeNull();
  expect(host.textContent).toContain('capture');
  await act(async () => chip.click());
  expect(opened).toEqual([{ sessionId: 'session-a', path: 'images/notes.md', trigger: chip }]);
  await unmount();
});

it("follows a link inside a project document from that document's folder", async () => {
  const { host, opened, unmount } = await render(
    createElement(MarkdownLink, { href: '../shared/glossary.md', children: 'Glossary' }),
    'docs/reports/hair.md',
  );
  await act(async () => host.querySelector<HTMLElement>('.markdown-local-chip')!.click());
  expect(opened[0]?.path).toBe('docs/shared/glossary.md');
  await unmount();
});

it('shows an Investigation record link as a chip with its label and no address', async () => {
  const href = `session://investigation/records/inv_report_1.json#sha256:${'a'.repeat(64)}`;
  const { host, unmount } = await render(createElement(MarkdownLink, { href, children: '调查报告' }));
  const chip = host.querySelector('.markdown-local-chip')!;
  expect(chip.textContent).toBe('调查报告');
  expect(chip.getAttribute('aria-haspopup')).toBe('dialog');
  await unmount();
});
