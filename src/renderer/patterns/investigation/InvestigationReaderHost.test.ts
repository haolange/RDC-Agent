// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InvestigationReaderHost } from './InvestigationReaderHost';
import { useInvestigationReader } from './investigationReaderContext';
import type { InvestigationReadIpcResult } from '@shared/types/renderdocInvestigation';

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
  data.read.mockResolvedValue(experimentRead());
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
    record: { title: 'Hair', mission: 'debugger', summary: '', claimIds: [], evidenceIds: [], experimentIds: [] },
    resolvedReport: { claims: [], experiments: [], evidence: [], missing: { claims: 0, experiments: 0, evidence: 0 } },
    figures: { experiments: [], evidence: [] },
  } satisfies InvestigationReadIpcResult);
  data.exportDeveloperReport.mockResolvedValue({ path: '/exports/Hair.zip' });
  await render('session');
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
  const exportButton = reader()!.querySelector<HTMLButtonElement>(
    '[aria-label="investigationReader.exportDeveloperReport"]',
  )!;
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
