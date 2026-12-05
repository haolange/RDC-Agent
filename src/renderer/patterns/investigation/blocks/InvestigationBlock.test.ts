// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VisualReportPage } from '../VisualReportPage';
import type { VisualReportView } from '@shared/types/investigationVisualReport';

vi.mock('../../../hooks/useElectronApi', () => ({ useElectronApi: () => null }));
vi.mock('../../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
    language: 'en',
  }),
}));
vi.mock('../../Markdown/markdownHighlight', () => ({ MARKDOWN_LANGUAGES: {}, MARKDOWN_LANGUAGE_ALIASES: {} }));
vi.mock('katex/dist/katex.min.css', () => ({}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const view: VisualReportView = {
  artifactId: 'visual-1',
  contentHash: `sha256:${'c'.repeat(64)}`,
  title: 'Frame structure',
  mission: 'analyzer',
  report: { artifactId: 'report-1', expectedHash: `sha256:${'a'.repeat(64)}` },
  reportCurrent: true,
  lead: [],
  sections: [
    {
      heading: 'Passes',
      blocks: [
        {
          path: 'sections/0/blocks/0',
          view: {
            type: 'passGraph',
            title: 'Frame graph',
            nodes: [
              { id: 'shadow', label: 'Shadow', basis: 'observed' },
              { id: 'main', label: 'Main', basis: 'observed' },
              { id: 'ui', label: 'UI', basis: 'inferred' },
            ],
            edges: [{ from: 'shadow', to: 'main', basis: 'inferred' }],
          },
        },
      ],
    },
  ],
};

it('draws an investigation block in its presentation frame and traces a selected pass', () => {
  act(() => root.render(createElement(VisualReportPage, { sessionId: 'session-1', view })));
  const frame = container.querySelector('[data-block-path="sections/0/blocks/0"]');
  expect(frame?.querySelectorAll('path.pass-graph-edge.is-inferred').length).toBe(1);
  const shadow = frame?.querySelector<SVGGElement>('[aria-label="Shadow"]');
  act(() => shadow?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  expect(shadow?.getAttribute('aria-pressed')).toBe('true');
  expect(frame?.querySelector('[aria-label="Main"]')?.classList.contains('is-related')).toBe(true);
  expect(frame?.querySelector('[aria-label="UI"]')?.classList.contains('is-dimmed')).toBe(true);
});
