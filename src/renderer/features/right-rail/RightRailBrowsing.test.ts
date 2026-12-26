// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { investigationRecordLink } from '@shared/types/renderdocInvestigation';
import { MessageMarkdown } from '../../patterns/Markdown/MessageMarkdown';
import { MarkdownSourceProvider } from '../../patterns/Markdown/markdownSources';
import { InvestigationReaderHost } from '../../patterns/investigation/InvestigationReaderHost';
import { ReportReviewPage } from '../../patterns/investigation/ReportReviewPage';
import { RightRailArtifactList } from './RightRailArtifactList';
import { RightRailContext } from './RightRailContext';
import type { InvestigationArtifactRow, InvestigationListPage, TaskContextPanelViewModel } from '@shared/types/trace';
import type {
  ClaimRecord,
  ExperimentRecord,
  InvestigationReadIpcResult,
  InvestigationReport,
} from '@shared/types/renderdocInvestigation';
const data = vi.hoisted(() => ({ sessionId: 'session', list: vi.fn(), read: vi.fn(), copy: vi.fn(), open: vi.fn() }));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) =>
    select({ currentProject: { projectId: 'project' }, currentSessionId: data.sessionId }),
}));
vi.mock('../../hooks/appShellBridge', () => ({ openAppPath: data.open }));
vi.mock('../../lib/clipboard', () => ({
  useCopyText: () => async (text: string) => {
    try {
      await data.copy(text);
      return true;
    } catch {
      return false;
    }
  },
}));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { investigation: { list: data.list, read: data.read } };
  return { useElectronApi: () => api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string, values?: { count: number }) => (values ? `${key}:${values.count}` : key) }),
}));
const row = (index: number): InvestigationArtifactRow => ({
  artifactId: `artifact-${index}`,
  kind: 'evidence',
  recordType: 'EvidenceRecord',
  status: 'ready',
  mission: 'debugger',
  title: `Evidence ${index}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  contentHash: `sha256:${'a'.repeat(64)}`,
  contentHashShort: 'sha256:aaa',
  sourceRefCount: 1,
  degraded: false,
});
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).focus();
    (element as HTMLElement).click();
  });
};
/** The workbench mounts one record reader; rows and links open records through it. */
const inReader = (child: ReturnType<typeof createElement>) => createElement(InvestigationReaderHost, null, child);
const named = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll('button')].find((el) => el.textContent === text);
/** The reader's one diagnostics entry: the header's ⋯ menu, then its copy item. Returns the menu trigger. */
const copyReaderDiagnostics = async (reader: Element) => {
  const trigger = reader.querySelector('[data-testid="investigation-reader-diagnostics-menu"]');
  await click(trigger);
  await click(document.querySelector('[data-testid="investigation-reader-diagnostics"]'));
  return trigger;
};
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.sessionId = 'session';
  data.list.mockReset();
  data.copy.mockResolvedValue(undefined);
  data.open.mockResolvedValue(undefined);
  data.read.mockResolvedValue({ ok: false, status: 'hash-mismatch', error: 'Expected hash differs' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
it('opens the exact report linked in a reply through the session reader and refuses unbound local paths', async () => {
  const uri = 'session://investigation/records/current-report.json';
  const hash = `sha256:${'e'.repeat(64)}`;
  const content = `[Report](${investigationRecordLink(uri, hash)}) [Local](file:///outside/report) [Unversioned](${uri})`;
  const answer = (sessionId: string | null) =>
    inReader(
      createElement(MarkdownSourceProvider, {
        sources: [],
        sessionId,
        children: createElement(MessageMarkdown, { content, deferHeavyPlugins: true }),
      }),
    );
  data.sessionId = 'owner';
  await act(async () => root.render(answer(null)));
  expect(host.querySelector('a')).toBeNull();
  await act(async () => root.render(answer('owner')));
  const links = host.querySelectorAll('a');
  expect(links).toHaveLength(1);
  expect(links[0]?.textContent).toBe('Report');
  await click(links[0]);
  expect(data.read).toHaveBeenCalledWith({ sessionId: 'owner', artifactId: 'current-report', expectedHash: hash });
  expect(document.querySelector('[data-testid="investigation-reader-integrity"]')).not.toBeNull();
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.activeElement).toBe(host.querySelector('a'));
  await click(host.querySelector('a'));
  data.sessionId = 'new-session';
  await act(async () => root.render(answer('new-session')));
  expect(document.querySelector('[data-testid="investigation-reader"]')).toBeNull();
});
it('names generated context files without changing ordinary filenames or open targets', async () => {
  const path = '/actual/call_0123456789abcdef0123456789abcdef.json';
  const task = {
    projectId: 'project',
    sessionId: 'session',
    resources: [
      { id: 'a', kind: 'file', label: path.slice(8), path },
      { id: 'b', kind: 'file', label: 'call_notes.json' },
    ],
  } as TaskContextPanelViewModel;
  await act(async () => root.render(createElement(RightRailContext, { task })));
  expect(host.textContent).toContain('control.rightRail.context.generated.tool:1');
  expect(host.textContent).toContain('call_notes.json');
  expect(host.innerHTML).not.toContain('0123456789abcdef');
  await click(host.querySelector('.right-rail-compact-row'));
  expect(data.open).toHaveBeenCalledWith(path);
});

it.each([0, 5, 6])('shows only five artifact rows and a functional overflow entry for %i total', async (total) => {
  await act(async () =>
    root.render(
      inReader(
        createElement(RightRailArtifactList, {
          artifacts: {
            rows: Array.from({ length: Math.min(total, 5) }, (_, i) => row(i)),
            totalCount: total,
            storeDegraded: false,
          },
        }),
      ),
    ),
  );
  expect(host.querySelectorAll('.right-rail-compact-row')).toHaveLength(Math.min(total, 5));
  expect(Boolean(host.querySelector('.right-rail-browse-all'))).toBe(total > 5);
  expect(host.textContent).not.toContain('copyId');
  expect(host.textContent).not.toContain('status.ready');
});
it('pages beyond fifty, opens nested reader, copies full ID and closes only the top layer', async () => {
  data.list.mockResolvedValueOnce({
    rows: Array.from({ length: 50 }, (_, i) => row(i)),
    totalCount: 57,
    storeDegraded: false,
    nextCursor: { createdAt: row(0).createdAt, artifactId: 'artifact-49' },
  });
  data.list.mockResolvedValueOnce({
    rows: Array.from({ length: 7 }, (_, i) => row(i + 50)),
    totalCount: 57,
    storeDegraded: false,
  });
  await act(async () =>
    root.render(
      inReader(
        createElement(RightRailArtifactList, { artifacts: { rows: [row(0)], totalCount: 57, storeDegraded: false } }),
      ),
    ),
  );
  await click(host.querySelector('.right-rail-browse-all'));
  const list = document.querySelector('[data-testid="investigation-list"]')!;
  expect(list.querySelectorAll('.right-rail-compact-row')).toHaveLength(50);
  await click(named(list, 'control.rightRail.browse.more'));
  expect(list.querySelectorAll('.right-rail-compact-row')).toHaveLength(57);
  expect(document.activeElement).toBe(list.querySelectorAll('.right-rail-compact-row')[50]);
  expect(data.list.mock.calls[1][0].cursor.artifactId).toBe('artifact-49');
  await click(list.querySelector('.right-rail-compact-row'));
  const reader = document.querySelector('[data-testid="investigation-reader"]')!;
  const integrity = reader.querySelector('[data-testid="investigation-reader-integrity"]')!;
  expect(integrity.textContent).toContain('investigationReader.integrity.hashMismatch');
  expect(reader.textContent).not.toContain('artifact-0');
  expect(reader.querySelectorAll('[aria-label="app.copyDiagnostics"]')).toHaveLength(0);
  const trigger = await copyReaderDiagnostics(reader);
  expect(data.copy).toHaveBeenCalledWith(expect.stringContaining('ID: artifact-0'));
  expect(trigger?.getAttribute('data-tooltip')).toBe('app.copied');
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.querySelector('[data-testid="investigation-reader"]')).toBeNull();
  expect(document.querySelector('[data-testid="investigation-list"]')).toBe(list);
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.querySelector('[data-testid="investigation-list"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('.right-rail-browse-all'));
});
it('shows a retryable error and ignores a late page after switching sessions', async () => {
  data.list.mockRejectedValueOnce(new Error('offline'));
  const props = { artifacts: { rows: [row(0)], totalCount: 6, storeDegraded: false } };
  await act(async () => root.render(inReader(createElement(RightRailArtifactList, props))));
  await click(host.querySelector('.right-rail-browse-all'));
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  let finish!: (page: InvestigationListPage) => void;
  data.list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click(named(document, 'control.rightRail.browse.retry'));
  data.sessionId = 'other';
  await act(async () => root.render(inReader(createElement(RightRailArtifactList, props))));
  await act(async () => finish({ rows: [row(56)], totalCount: 6, storeDegraded: false }));
  expect(document.querySelector('[data-testid="investigation-list"]')).toBeNull();
  expect(host.textContent).not.toContain('Evidence 56');
});
it('bounds context, mounts fifty at a time, opens a real path and provides readonly no-path details', async () => {
  const task = {
    projectId: 'project',
    sessionId: 'session',
    resources: Array.from({ length: 57 }, (_, i) => ({
      id: `resource-${i}`,
      kind: 'file',
      label: `Resource ${i}`,
      summary: 'Full resource summary',
      ...(i === 0 ? { path: '/actual/file' } : {}),
    })),
  } as TaskContextPanelViewModel;
  await act(async () => root.render(createElement(RightRailContext, { task })));
  expect(host.querySelectorAll('.right-rail-compact-row')).toHaveLength(5);
  expect(host.textContent).not.toContain('Full resource summary');
  await click(host.querySelector('.right-rail-compact-row'));
  expect(data.open).toHaveBeenCalledWith('/actual/file');
  await click(host.querySelector('.right-rail-browse-all'));
  const list = document.querySelector('[data-testid="context-list"]')!;
  expect(list.querySelectorAll('.right-rail-compact-row')).toHaveLength(50);
  await click(named(list, 'control.rightRail.browse.more'));
  expect(list.querySelectorAll('.right-rail-compact-row')).toHaveLength(57);
  expect(document.activeElement).toBe(list.querySelectorAll('.right-rail-compact-row')[50]);
  await click(list.querySelectorAll('.right-rail-compact-row')[56]);
  expect(document.body.textContent).not.toContain('resource-56');
  expect(document.body.textContent).toContain('Full resource summary');
  await click(document.querySelector('[data-testid="right-rail-context-copy-diagnostics"]'));
  expect(data.copy).toHaveBeenCalledWith('ID: resource-56');
  await act(async () => root.render(createElement(RightRailContext, { task: { ...task, sessionId: 'next' } })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('names generated context files without changing ordinary filenames or open targets', async () => {
  const path = '/actual/call_0123456789abcdef0123456789abcdef.json';
  const task = {
    projectId: 'project',
    sessionId: 'session',
    resources: [
      { id: 'a', kind: 'file', label: path.slice(8), path },
      { id: 'b', kind: 'file', label: 'call_notes.json' },
    ],
  } as TaskContextPanelViewModel;
  await act(async () => root.render(createElement(RightRailContext, { task })));
  expect(host.textContent).toContain('control.rightRail.context.generated.tool:1');
  expect(host.textContent).toContain('call_notes.json');
  expect(host.innerHTML).not.toContain('0123456789abcdef');
  await click(host.querySelector('.right-rail-compact-row'));
  expect(data.open).toHaveBeenCalledWith(path);
});

it.each([0, 5, 6])('keeps context overflow discoverable at boundary %i', async (total) => {
  const task = {
    projectId: 'project',
    sessionId: 'session',
    resources: Array.from({ length: total }, (_, i) => ({ id: `r-${i}`, kind: 'file', label: `Resource ${i}` })),
  } as TaskContextPanelViewModel;
  await act(async () => root.render(createElement(RightRailContext, { task })));
  expect(host.querySelectorAll('.right-rail-compact-row')).toHaveLength(Math.min(total, 5));
  expect(Boolean(host.querySelector('.right-rail-browse-all'))).toBe(total > 5);
});
it('reports a diagnostics clipboard failure inside reader without reporting success', async () => {
  data.copy.mockRejectedValueOnce(new Error('clipboard unavailable'));
  await act(async () =>
    root.render(
      inReader(
        createElement(RightRailArtifactList, { artifacts: { rows: [row(0)], totalCount: 1, storeDegraded: false } }),
      ),
    ),
  );
  await click(host.querySelector('.right-rail-compact-row'));
  const reader = document.querySelector('[data-testid="investigation-reader"]')!;
  const trigger = await copyReaderDiagnostics(reader);
  expect(data.copy).toHaveBeenCalledWith(expect.stringContaining('ID: artifact-0'));
  expect(trigger?.getAttribute('data-tooltip')).toBe('app.moreActions');
});
const cause = (manifestation: string): NonNullable<ClaimRecord['rootCause']> => ({
  trigger: 'Hair pass binds the shadow atlas',
  faultLocation: 'Shadow sampler bias',
  failureMechanism: 'Depth compare without slope bias',
  propagation: 'Strands self-shadow',
  manifestation,
  scope: 'Hair shading',
  counterfactualEvidence: 'Bias restores the strands',
});
const claim = (claimId: string, statement: string, manifestation: string, pass: string): ClaimRecord => ({
  claimId,
  claimKind: 'causal_conclusion',
  statement,
  epistemic: 'observed',
  confidence: 'strong',
  verification: 'replay_counterfactual',
  worldStateId: 'world',
  experimentId: null,
  declaresCounterfactual: false,
  scope: { capture: 'BlackHair.rdc', pass },
  rootCause: cause(manifestation),
});
const experiment: ExperimentRecord = {
  experimentId: 'exp-1',
  hypothesisClaimId: 'claim-a',
  intervention: { type: 'Raise slope bias', payload: {} },
  baselineWorldStateId: 'b',
  variantWorldStateId: 'v',
  restoredWorldStateId: 'r',
  controlledVariables: [],
  changedVariables: ['slopeBias', 'constantBias'],
  metrics: [],
  protocol: { kind: 'A-B-A', warmup: 0, noiseThreshold: 0 },
  result: { summary: 'Strands lit again', accepted: true },
  rollback: { executed: true, baselineRestored: true, verifyEvidenceIds: [] },
  status: 'rolled_back',
};
const reportRead = (): InvestigationReadIpcResult => ({
  ok: true,
  status: 'ready',
  contentHash: row(0).contentHash,
  manifest: {
    artifactId: 'artifact-0',
    mission: 'debugger',
    kind: 'report',
    status: 'ready',
    title: 'Hair shadow report',
    summary: 'Shadow bias',
    contentRef: 'record.json',
    sourceRefs: [],
    contentHash: row(0).contentHash,
    recordType: 'InvestigationReport',
    createdAt: row(0).createdAt,
  },
  record: {
    title: 'Hair shadow report',
    mission: 'debugger',
    summary: 'Missing slope bias darkens the hair.',
    claimIds: ['claim-a', 'claim-b', 'claim-gone'],
    evidenceIds: ['ev-hair'],
    experimentIds: ['exp-1'],
  },
  resolvedReport: {
    claims: [
      claim('claim-a', 'Front strands go black', 'Black front strands', 'HairForward'),
      claim('claim-b', 'Back strands band', 'Banded back strands', 'HairDeferred'),
    ],
    experiments: [experiment],
    evidence: [],
    missing: { claims: 1, experiments: 0, evidence: 0 },
  },
});
it('reads a report as one shared mechanism, a comparison and its experiments, with one diagnostics entry', async () => {
  data.read.mockResolvedValueOnce(reportRead());
  const render = (rows: InvestigationArtifactRow[]) =>
    act(async () =>
      root.render(
        inReader(createElement(RightRailArtifactList, { artifacts: { rows, totalCount: 1, storeDegraded: false } })),
      ),
    );
  await render([row(0)]);
  await click(host.querySelector('.right-rail-compact-row'));
  const reader = document.querySelector('[data-testid="investigation-reader"]')!;
  const report = reader.querySelector('.investigation-report')!;
  expect(report.textContent?.match(/Depth compare without slope bias/g)).toHaveLength(1);
  const claims = [...report.querySelectorAll('.investigation-report-claim')];
  expect(claims.map((item) => item.querySelector('p')?.textContent)).toEqual([
    'Front strands go black',
    'Back strands band',
  ]);
  expect(claims.map((item) => item.querySelector('dd')?.textContent)).toEqual([
    'Black front strands',
    'Banded back strands',
  ]);
  for (const item of claims) {
    expect(item.querySelector('.investigation-report-claim-tags')?.textContent).toBeTruthy();
    expect(item.textContent).not.toContain('Shadow sampler bias');
  }
  expect(report.textContent).toContain('HairForward · HairDeferred');
  expect(report.querySelector('[role="note"]')?.textContent).toBe('investigationReader.report.missingRecords:1');
  expect(report.querySelector('table tbody tr')?.textContent).toContain('Strands lit again');
  expect(report.textContent).not.toMatch(/claim-a|exp-1|ev-hair/);
  // The record and the report it holds leave through the header's one menu.
  await copyReaderDiagnostics(reader);
  expect(data.copy).toHaveBeenCalledWith(expect.stringMatching(/ID: artifact-0[\s\S]*ev-hair[\s\S]*exp-1/));
  // A projection refresh redraws the row that opened the report; closing still returns focus to its successor.
  await render([]);
  await render([row(0)]);
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.querySelector('[data-testid="investigation-reader"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('[data-artifact-id="artifact-0"]'));
});
it('reads a single claim as itself, with its root cause in full and no comparison table', async () => {
  const read = reportRead();
  const only = read.resolvedReport!.claims[0]!;
  const report = read.record as InvestigationReport;
  await act(async () =>
    root.render(
      createElement(ReportReviewPage, {
        sessionId: 'session',
        report,
        resolved: {
          claims: [only],
          experiments: [],
          evidence: [],
          missing: { claims: 0, experiments: 0, evidence: 0 },
        },
      }),
    ),
  );
  expect(host.querySelector('table')).toBeNull();
  expect(host.querySelector('.investigation-report-claim')?.textContent).toContain('Shadow sampler bias');
  expect(host.querySelector('[role="note"]')).toBeNull();
});
