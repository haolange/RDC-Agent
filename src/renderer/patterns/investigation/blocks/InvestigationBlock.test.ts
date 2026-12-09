// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VisualReportPage } from '../VisualReportPage';
import type { InvestigationBlockView, VisualReportView } from '@shared/types/investigationVisualReport';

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

const graph: Extract<InvestigationBlockView, { type: 'passGraph' }> = {
  type: 'passGraph',
  title: 'Frame graph',
  nodes: [
    { id: 'shadow', label: 'Shadow', basis: 'observed' },
    { id: 'main', label: 'Main', basis: 'observed' },
    { id: 'ui', label: 'UI', basis: 'inferred' },
  ],
  edges: [{ from: 'shadow', to: 'main', basis: 'inferred' }],
};

const view: VisualReportView = {
  artifactId: 'visual-1',
  contentHash: `sha256:${'c'.repeat(64)}`,
  title: 'Frame structure',
  mission: 'analyzer',
  report: { artifactId: 'report-1', expectedHash: `sha256:${'a'.repeat(64)}` },
  reportCurrent: true,
  highlights: [],
  surface: {
    kind: 'canvas',
    root: 'page',
    nodes: {
      page: {
        type: 'tabs',
        style: 'tabs',
        tabs: [
          { label: 'Graph', child: 'graph' },
          { label: 'Evidence', child: 'evidence' },
        ],
      },
      graph,
      evidence: { type: 'stack', children: ['chain', 'samples'] },
      chain: {
        type: 'evidenceChain',
        title: 'Why',
        items: [
          { kind: 'evidence', evidenceId: 'ev-1', summary: 'Shadow pass writes the map', epistemic: 'observed' },
          { kind: 'claim', claimId: 'claim-1', statement: 'Main reads it', verification: 'observed' },
        ],
      },
      samples: {
        type: 'pixelSamples',
        title: 'Colour',
        columns: ['Baseline', 'Variant'],
        rows: [
          {
            label: 'Centre',
            cells: [
              { rgba: [0.5, 0.25, 0, 1], unchanged: false },
              { rgba: [0.5, 0.25, 0, 1], unchanged: true },
            ],
          },
        ],
      },
    },
  },
};

it('draws the tree: an investigation component in its frame, the other tab only once the reader switches to it', () => {
  act(() =>
    root.render(createElement(VisualReportPage, { sessionId: 'session-1', view, readerTitle: 'Investigation' })),
  );
  const frame = container.querySelector('[data-block-path="components/graph"]');
  expect(frame?.querySelectorAll('path.pass-graph-edge.is-inferred').length).toBe(1);
  const shadow = frame?.querySelector<SVGGElement>('[aria-label="Shadow"]');
  act(() => shadow?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  expect(shadow?.getAttribute('aria-pressed')).toBe('true');
  expect(frame?.querySelector('[aria-label="Main"]')?.classList.contains('is-related')).toBe(true);
  expect(frame?.querySelector('[aria-label="UI"]')?.classList.contains('is-dimmed')).toBe(true);
  expect(container.querySelector('[data-block-path="components/chain"]')).toBeNull();

  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  act(() => tabs[1]!.click());
  expect(container.querySelector('[data-block-path="components/graph"]')).toBeNull();
  expect(container.querySelector('[data-block-path="components/chain"]')?.textContent).toContain(
    'investigationReader.blocks.epistemic.observed',
  );
  const cells = container.querySelectorAll('[data-block-path="components/samples"] tbody td');
  expect(cells[0]?.textContent).toBe('0.500, 0.250, 0, 1');
  expect(cells[1]?.textContent).toBe('presentation.unchanged');
  expect(cells[1]?.querySelector('rect')?.getAttribute('fill')).toBe('rgb(128, 64, 0)');
});
