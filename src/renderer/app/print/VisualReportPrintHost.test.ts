// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useVisualReportPrint } from '../../patterns/investigation/visualReportPrintContext';
import { VisualReportPrintHost } from './VisualReportPrintHost';
import type { VisualReportView } from '@shared/types/investigationVisualReport';

const data = vi.hoisted(() => ({ exportPdf: vi.fn(), themes: [] as string[] }));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { investigation: { exportVisualReportPdf: data.exportPdf } };
  return { useElectronApi: () => api };
});
vi.mock('../../hooks/useDesktopShell', () => ({ useDesktopShell: () => true }));
vi.mock('./printSurface', () => ({ settlePrintSurface: () => Promise.resolve() }));
vi.mock('../theme/applyChromeTheme', () => ({
  applyChromeTheme: (_appearance: unknown, theme: string) => data.themes.push(theme),
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key, language: 'en' }) }));

const view: VisualReportView = {
  artifactId: 'visual-1',
  contentHash: `sha256:${'c'.repeat(64)}`,
  title: 'Hair, laid out',
  mission: 'debugger',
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
          { label: 'Strands', child: 'strands' },
          { label: 'More', child: 'more' },
        ],
      },
      strands: { type: 'heading', text: 'Strand order' },
      more: { type: 'collapsible', title: 'Detail', open: false, children: ['detail'] },
      detail: { type: 'heading', text: 'Folded detail' },
    },
  },
};

let root: Root;
let outcome: unknown;

function Printer() {
  const print = useVisualReportPrint();
  return createElement(
    'button',
    { type: 'button', onClick: () => print?.('session', view).catch((reason: unknown) => (outcome = reason)) },
    'Print',
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.themes.length = 0;
  outcome = undefined;
  useAppSettingsStore.setState((state) => ({
    systemTheme: 'dark',
    settings: { ...state.settings, appearance: { ...state.settings.appearance, theme: 'system' } },
  }));
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

it('prints in the light theme and gives the window its own theme and layout back when the export fails', async () => {
  let fail: (reason: Error) => void = () => undefined;
  data.exportPdf.mockReturnValue(new Promise((_, reject) => (fail = reject)));
  await act(async () => root.render(createElement(VisualReportPrintHost, null, createElement(Printer))));
  await act(async () => document.querySelector('button')!.click());

  expect(data.exportPdf).toHaveBeenCalledWith({
    sessionId: 'session',
    artifactId: 'visual-1',
    expectedHash: view.contentHash,
  });
  expect(document.documentElement.dataset.printSurface).toBe('');
  // A print cannot be switched: every tab and collapsible lies open under its title.
  const printed = document.querySelector('.print-surface [data-testid="visual-report"]');
  expect(printed?.querySelector('.visual-report-title')?.textContent).toBe(view.title);
  expect(printed?.querySelector('[role="tab"]')).toBeNull();
  expect([...printed!.querySelectorAll('.surface-group-title')].map((title) => title.textContent)).toEqual([
    'Strands',
    'More',
    'Detail',
  ]);
  expect(printed?.textContent).toContain('Folded detail');
  expect(data.themes).toEqual(['light']);

  await act(async () => fail(new Error('printToPDF failed')));
  expect(outcome).toEqual(new Error('printToPDF failed'));
  expect(document.documentElement.dataset.printSurface).toBeUndefined();
  expect(document.querySelector('.print-surface')).toBeNull();
  expect(data.themes).toEqual(['light', 'dark']);
});
