// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MarkdownSourceProvider } from '../Markdown/markdownSources';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { InvestigationReaderContext, type InvestigationReaderRequest } from './investigationReaderContext';
import { VisualReportRequestContext, type VisualReportRequest } from './visualReportRequestContext';
import type { ClaimRecord, InvestigationReadIpcResult } from '@shared/types/renderdocInvestigation';

const data = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { investigation: { read: data.read, exportDeveloperReport: vi.fn() } };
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

const hashOf = (letter: string) => `sha256:${letter.repeat(64)}`;
const linkTo = (artifactId: string, hash: string) => `session://investigation/records/${artifactId}.json#${hash}`;
const REPORT = linkTo('report-1', hashOf('a'));
const EXPERIMENT = linkTo('exp-artifact', hashOf('b'));

const claim = (claimId: string, verification: ClaimRecord['verification']) =>
  ({ claimId, verification }) as unknown as ClaimRecord;

const manifestOf = (artifactId: string, kind: 'report' | 'experiment', hash: string) => ({
  artifactId,
  mission: 'optimizer' as const,
  kind,
  status: 'ready' as const,
  title: 'Shadow cascades cost',
  summary: '',
  contentRef: 'record.json',
  sourceRefs: [],
  contentHash: hash,
  recordType: kind === 'report' ? ('InvestigationReport' as const) : ('ExperimentRecord' as const),
  createdAt: '2026-12-05T00:00:00.000Z',
});

const reportRead: InvestigationReadIpcResult = {
  ok: true,
  status: 'ready',
  contentHash: hashOf('a'),
  manifest: manifestOf('report-1', 'report', hashOf('a')),
  record: {
    title: 'Shadow cascades cost',
    mission: 'optimizer',
    summary: '',
    claimIds: [],
    evidenceIds: [],
    experimentIds: ['exp-1'],
  },
  resolvedReport: {
    claims: [claim('c1', 'observed'), claim('c2', 'replay_counterfactual'), claim('c3', 'observed')],
    experiments: [{ experimentId: 'exp-1' } as never],
    evidence: [],
    missing: { claims: 0, experiments: 0, evidence: 0 },
  },
  figures: {
    experiments: [
      {
        experimentId: 'exp-1',
        phases: {
          baseline: 'verified',
          intervention: 'verified',
          variant: 'verified',
          rollback: 'verified',
          restored: 'verified',
        },
        images: [],
        measurement: {
          method: 'frame_timing',
          unit: 'seconds',
          samples: { baseline: [0.02, 0.021, 0.022], variant: [0.015, 0.016, 0.017], restored: [0.021] },
        },
        unreadableReceipts: 0,
      },
    ],
    evidence: [],
  },
};

let root: Root | null = null;
const opened: InvestigationReaderRequest[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  opened.length = 0;
  data.read.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function render(content: string, options: { streaming?: boolean; request?: VisualReportRequest | null } = {}) {
  const tree = createElement(InvestigationReaderContext.Provider, {
    value: (request: InvestigationReaderRequest) => opened.push(request),
    children: createElement(VisualReportRequestContext.Provider, {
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

const buttonNamed = (key: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.startsWith(key));

it('turns a lone report link in a finished answer into its card and sends the visual report request for it', async () => {
  data.read.mockResolvedValue(reportRead);
  const send = vi.fn().mockResolvedValue({ status: 'accepted' });
  await render(`Cascades halved the shadow pass.\n\n[Report](${REPORT})\n\nSee also [the trial](${EXPERIMENT}).`, {
    request: { unavailable: null, send },
  });

  const card = document.querySelector('[data-testid="investigation-result-card"]')!;
  expect(card.textContent).toContain('Shadow cascades cost');
  expect(card.textContent).toContain('"level":"investigationReader.report.verification.observed","count":2');
  expect(card.textContent).toContain('"level":"investigationReader.report.verification.replay_counterfactual"');
  expect(card.querySelector('.investigation-result-card-headline')?.textContent).toMatch(/21 ms.*16 ms.*-23\.8%/);
  // The link inside a sentence stays a chip, and only the report was read.
  expect(document.querySelector(`a.markdown-local-chip[href="${EXPERIMENT}"]`)).not.toBeNull();
  expect(data.read).toHaveBeenCalledTimes(1);

  await act(async () => buttonNamed('investigationReader.card.openReport')!.click());
  expect(opened).toEqual([
    expect.objectContaining({ sessionId: 'session-a', artifactId: 'report-1', contentHash: hashOf('a') }),
  ]);

  await act(async () => buttonNamed('investigationReader.card.generateVisualReport')!.click());
  expect(send).toHaveBeenCalledWith(
    'session-a',
    `investigationReader.card.generatePrompt:${JSON.stringify({ report: `[Shadow cascades cost](${REPORT})` })}`,
  );
});

it('keeps the chip while the answer streams and for a record that is not a report', async () => {
  data.read.mockResolvedValue({ ...reportRead, manifest: manifestOf('exp-artifact', 'experiment', hashOf('b')) });
  await render(`[Trial](${EXPERIMENT})`, { streaming: true });
  expect(data.read).not.toHaveBeenCalled();
  expect(document.querySelector(`a.markdown-local-chip[href="${EXPERIMENT}"]`)).not.toBeNull();

  await render(`[Trial](${EXPERIMENT})`);
  expect(data.read).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-testid="investigation-result-card"]')).toBeNull();
  expect(document.querySelector(`a.markdown-local-chip[href="${EXPERIMENT}"]`)).not.toBeNull();
});

it('offers the visual report only where a Composer can send it, and not to a Mission profile', async () => {
  data.read.mockResolvedValue(reportRead);
  await render(`[Report](${REPORT})`);
  expect(buttonNamed('investigationReader.card.openReport')).toBeDefined();
  expect(buttonNamed('investigationReader.card.generateVisualReport')).toBeUndefined();

  await render(`[Report](${REPORT})`, { request: { unavailable: 'planning', send: vi.fn() } });
  expect(buttonNamed('investigationReader.card.generateVisualReport')!.disabled).toBe(true);
  expect(document.body.textContent).toContain('investigationReader.card.generateNeedsGeneral');
});
