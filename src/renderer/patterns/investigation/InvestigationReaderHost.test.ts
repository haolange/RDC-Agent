// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkflowStore } from '../../stores/workflowStore';
import { InvestigationReaderHost } from './InvestigationReaderHost';
import { useInvestigationReader } from './investigationReaderContext';
import type { InvestigationReadIpcResult } from '@shared/types/renderdocInvestigation';
import type { SessionTracePresentation } from '@shared/types/trace';

const data = vi.hoisted(() => ({ sessionId: 'session', read: vi.fn(), exportDeveloperReport: vi.fn() }));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) => select({ currentSessionId: data.sessionId }),
}));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { investigation: { read: data.read, exportDeveloperReport: data.exportDeveloperReport } };
  return { useElectronApi: () => api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) => (params?.file ? `${key}:${params.file}` : key),
    language: 'en',
  }),
}));

const hash = `sha256:${'b'.repeat(64)}`;
const experimentRead = (): InvestigationReadIpcResult => ({
  ok: true,
  status: 'ready',
  contentHash: hash,
  manifest: {
    artifactId: 'exp-artifact',
    mission: 'debugger',
    kind: 'experiment',
    status: 'ready',
    title: 'Raise slope bias',
    summary: '',
    contentRef: 'record.json',
    sourceRefs: [],
    contentHash: hash,
    recordType: 'ExperimentRecord',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  record: {
    experimentId: 'exp-1',
    hypothesisClaimId: 'claim-a',
    intervention: { type: 'Raise slope bias', payload: {} },
    baselineWorldStateId: 'b',
    variantWorldStateId: 'v',
    restoredWorldStateId: 'r',
    controlledVariables: [],
    changedVariables: ['slopeBias'],
    metrics: [],
    protocol: { kind: 'A-B-A', warmup: 0, noiseThreshold: 0 },
    result: { summary: 'Strands lit again', accepted: true },
    rollback: { executed: true, baselineRestored: true, verifyEvidenceIds: [] },
    status: 'rolled_back',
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
          restored: 'missing',
        },
        images: [],
        unreadableReceipts: 0,
      },
    ],
    evidence: [],
  },
});

function Opener({ sessionId }: { sessionId: string }) {
  const open = useInvestigationReader();
  return createElement(
    'button',
    {
      type: 'button',
      className: 'opener',
      onClick: () =>
        open?.({ sessionId, artifactId: 'exp-artifact', contentHash: hash, refocusSelector: 'button.opener' }),
    },
    'Open',
  );
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = (sessionId: string) =>
  act(async () => root.render(createElement(InvestigationReaderHost, null, createElement(Opener, { sessionId }))));
const press = (key: string) => act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key })));
const reader = () => document.querySelector('[data-testid="investigation-reader"]');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.sessionId = 'session';
  data.read.mockReset().mockResolvedValue(experimentRead());
  useWorkflowStore.getState().reset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('shows a closed experiment short of a signed step as incomplete, with the step marked missing', async () => {
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  const phases = [...reader()!.querySelectorAll('.investigation-phase')].map((phase) => phase.className);
  expect(phases).toHaveLength(5);
  expect(phases[4]).toContain('is-missing');
  expect(reader()!.textContent).toContain('investigationReader.experimentIncomplete');
});

it('names a version status beside the kind under the title, and says nothing of a ready one', async () => {
  const meta = () => reader()!.querySelector('.ui-reading-sheet-meta')!.textContent;
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  expect(meta()).toBe('control.rightRail.artifacts.kind.experiment');
  await press('Escape');

  const ready = experimentRead();
  data.read.mockResolvedValue({ ...ready, manifest: { ...ready.manifest!, status: 'stale' } });
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  expect(meta()).toBe('control.rightRail.artifacts.kind.experiment · control.rightRail.artifacts.status.stale');
});

it('leaves the expanded size on the first Escape and closes on the second, focus back on the opener', async () => {
  await render('session');
  const opener = host.querySelector<HTMLButtonElement>('.opener')!;
  opener.focus();
  await act(async () => opener.click());
  await act(async () => reader()!.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!.click());
  expect(reader()!.classList.contains('is-expanded')).toBe(true);
  await press('Escape');
  expect(reader()!.classList.contains('is-expanded')).toBe(false);
  await press('Escape');
  expect(reader()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it('closes when the workbench moves to another session', async () => {
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  expect(reader()).not.toBeNull();
  data.sessionId = 'other';
  await render('other');
  expect(reader()).toBeNull();
});

it('exports a report version as a technical report and names the saved file above the body', async () => {
  data.read.mockResolvedValue({
    ok: true,
    status: 'ready',
    contentHash: hash,
    manifest: { ...experimentRead().manifest!, kind: 'report', recordType: 'InvestigationReport', title: 'Hair' },
    record: {
      title: 'Hair',
      mission: 'debugger',
      summary: '',
      claimIds: [],
      evidenceIds: [],
      experimentIds: [],
      waivedChecks: [
        {
          check: 'independent_verifier',
          reason: 'User asked to deliver the observed result now.',
          userMessageId: 'turn-user-1',
        },
      ],
    },
    resolvedReport: { claims: [], experiments: [], evidence: [], missing: { claims: 0, experiments: 0, evidence: 0 } },
    figures: { experiments: [], evidence: [] },
  } satisfies InvestigationReadIpcResult);
  data.exportDeveloperReport.mockResolvedValue({ path: '/exports/Hair.zip' });
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  const exportButton = reader()!.querySelector<HTMLButtonElement>(
    '[aria-label="investigationReader.exportDeveloperReport"]',
  )!;
  const remaining = reader()!.querySelector('[data-testid="investigation-report-waived-list"]')?.textContent;
  expect(remaining).toContain('investigationReader.report.independentVerification');
  expect(remaining).toContain('User asked to deliver the observed result now.');
  expect(remaining).not.toMatch(/independent_verifier|turn-user-1/u);
  await act(async () => exportButton.click());
  expect(data.exportDeveloperReport).toHaveBeenCalledWith({
    sessionId: 'session',
    artifactId: 'exp-artifact',
    expectedHash: hash,
  });
  expect(reader()!.querySelector('.investigation-reader-notice')!.textContent).toContain(
    'investigationReader.exported:Hair.zip',
  );
});

it('reads a report on its visual report page: a component whose evidence moved on unreadable, its actions run', async () => {
  const report = experimentRead().manifest!;
  data.read.mockResolvedValue({
    ok: true,
    status: 'ready',
    contentHash: hash,
    manifest: { ...report, kind: 'report', recordType: 'InvestigationReport', title: 'Hair' },
    record: { title: 'Hair', mission: 'debugger', summary: '', claimIds: [], evidenceIds: [], experimentIds: [] },
    resolvedReport: { claims: [], experiments: [], evidence: [], missing: { claims: 0, experiments: 0, evidence: 0 } },
    figures: { experiments: [], evidence: [] },
    visualReport: {
      artifactId: 'visual-1',
      contentHash: `sha256:${'c'.repeat(64)}`,
      title: 'Hair, laid out',
      mission: 'debugger',
      report: { artifactId: 'exp-artifact', expectedHash: hash },
      reportCurrent: false,
      highlights: [],
      surface: {
        kind: 'canvas',
        root: 'page',
        nodes: {
          page: { type: 'stack', children: ['cause', 'next'] },
          cause: { type: 'unreadable', reason: 'ev-1 was superseded' },
          next: {
            type: 'actions',
            items: [
              {
                label: 'Export',
                action: { type: 'exportDeveloperReport', report: { artifactId: 'exp-artifact', expectedHash: hash } },
              },
            ],
          },
        },
      },
    },
  } satisfies InvestigationReadIpcResult);
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  expect(reader()!.querySelector('[data-testid="visual-report"]')).toBeNull();

  const visualTab = [...reader()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (tab) => tab.textContent === 'investigationReader.page.visual',
  )!;
  await act(async () => visualTab.click());
  const page = reader()!.querySelector('[data-testid="visual-report"]')!;
  expect(page.querySelector('.visual-report-title')?.textContent).toBe('Hair, laid out');
  expect(page.textContent).toContain('investigationReader.visual.superseded');
  expect(page.querySelector('[data-block-path="components/cause"]')!.textContent).toContain('presentation.unreadable');
  // The technical reason never shows on the page; only "copy details" carries it.
  expect(page.textContent).not.toContain('ev-1 was superseded');

  data.exportDeveloperReport.mockResolvedValue({ path: '/exports/Hair.zip' });
  const action = [...page.querySelectorAll<HTMLButtonElement>('.surface-actions button')].find(
    (button) => button.textContent === 'Export',
  )!;
  await act(async () => action.click());
  expect(data.exportDeveloperReport).toHaveBeenCalledWith({
    sessionId: 'session',
    artifactId: 'exp-artifact',
    expectedHash: hash,
  });
  expect(page.querySelector('.surface-actions .investigation-reader-notice')!.textContent).toContain(
    'investigationReader.exported:Hair.zip',
  );
});

it('updates the open visual report when the session publishes its exact linked version', async () => {
  const initial: InvestigationReadIpcResult = {
    ok: true,
    status: 'ready',
    contentHash: hash,
    manifest: { ...experimentRead().manifest!, kind: 'report', recordType: 'InvestigationReport', title: 'Hair' },
    record: { title: 'Hair', mission: 'debugger', summary: '', claimIds: [], evidenceIds: [], experimentIds: [] },
    resolvedReport: { claims: [], experiments: [], evidence: [], missing: { claims: 0, experiments: 0, evidence: 0 } },
  };
  const publish = (reportHash: string) =>
    useWorkflowStore.getState().setSessionTracePresentation('session', {
      sessionId: 'session',
      rightPanel: {
        artifacts: {
          rows: [],
          totalCount: 0,
          storeDegraded: false,
          surfaceRevisions: { graph: 'graph', visualByReportVersion: { [`exp-artifact#${reportHash}`]: 'visual-1' } },
        },
      },
    } as unknown as SessionTracePresentation);
  data.read.mockResolvedValue(initial);
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  const visualTab = [...reader()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (tab) => tab.textContent === 'investigationReader.page.visual',
  )!;
  await act(async () => visualTab.click());
  expect(reader()!.querySelector('[data-testid="visual-report-empty"]')).not.toBeNull();
  await act(async () => publish('a'.repeat(64)));
  expect(data.read).toHaveBeenCalledTimes(1);

  let resolve!: (result: InvestigationReadIpcResult) => void;
  data.read.mockReturnValueOnce(new Promise((done) => (resolve = done)));
  await act(async () => publish('b'.repeat(64)));
  expect(reader()!.querySelector('[data-testid="visual-report-empty"]')).not.toBeNull();
  await act(async () =>
    resolve({
      ...initial,
      visualReport: {
        artifactId: 'visual-1',
        contentHash: `sha256:${'c'.repeat(64)}`,
        title: 'Hair',
        mission: 'debugger',
        report: { artifactId: 'exp-artifact', expectedHash: hash },
        reportCurrent: true,
        highlights: [],
        surface: {
          kind: 'canvas',
          root: 'result',
          nodes: { result: { type: 'heading', text: 'Restored highlights' } },
        },
      },
    }),
  );
  expect(visualTab.getAttribute('aria-selected')).toBe('true');
  const visual = reader()!.querySelector('[data-testid="visual-report"]');
  expect(visual?.textContent).toContain('Restored highlights');
  expect(visual?.getAttribute('aria-label')).toBe('Hair');
  expect(visual?.querySelector('.visual-report-title')).toBeNull();
  expect(reader()!.querySelector('.ui-reading-sheet-title')?.textContent).toBe('Hair');
});

it('reads a knowledge proposal item by item, its sources as record chips and no card ids or hashes', async () => {
  const sourceHash = `sha256:${'c'.repeat(64)}`;
  data.read.mockResolvedValue({
    ok: true,
    status: 'ready',
    contentHash: hash,
    manifest: {
      ...experimentRead().manifest!,
      kind: 'knowledge_proposal',
      recordType: 'KnowledgeProposal',
      title: 'Distilled',
    },
    record: {
      items: [
        {
          action: 'narrow',
          type: 'pattern',
          title: 'Check the bias first',
          body: 'When the condition holds, compare the distinguishing value.',
          rationale: 'Established by observation.',
          scope: { api: 'Vulkan', exclusions: { gpuVendor: ['Other'] } },
          verification: { level: 'observed', note: 'Observed in replay.' },
          sourceRefs: [
            { uri: 'session://investigation/records/claim-a.json', expectedHash: sourceHash },
            { uri: 'session://tool-outputs/call-1.json', expectedHash: sourceHash },
          ],
          relatedCards: [{ cardId: 'user:patterns/bias.md', contentHash: 'd'.repeat(64), relation: 'specializes' }],
          negative: {
            when: 'Bias looked wrong',
            whatFailed: 'Raising it alone',
            why: 'The cause was upstream',
            evidence: 'Unchanged pixels',
            doNotRetryUnless: 'The upstream value is fixed',
          },
        },
      ],
    },
  } satisfies InvestigationReadIpcResult);
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  const body = reader()!.querySelector('.investigation-report')!;
  expect(body.querySelector('h3')!.textContent).toBe('Check the bias first');
  expect(body.textContent).toContain('investigationReader.proposal.action.narrow');
  expect(body.textContent).toContain('knowledgeCenter.typePattern');
  expect(body.textContent).toContain('investigationReader.report.verification.observed');
  expect(body.textContent).toContain('knowledgeCenter.scope.api');
  expect(body.textContent).toContain('The upstream value is fixed');
  const chips = body.querySelectorAll('a.markdown-local-chip');
  expect(chips).toHaveLength(1);
  expect(chips[0]!.getAttribute('href')).toBe(`session://investigation/records/claim-a.json#${sourceHash}`);
  expect(body.textContent).not.toMatch(/user:patterns|sha256|cccc/u);
});
