// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MarkdownSourceProvider } from '../Markdown/markdownSources';
import { MessageMarkdown } from '../Markdown/MessageMarkdown';
import { useWorkflowStore } from '../../stores/workflowStore';
import { ComposerRequestContext, type ComposerRequest } from '../composerRequestContext';
import { InvestigationReaderContext, type InvestigationReaderRequest } from './investigationReaderContext';
import type { SessionTracePresentation } from '@shared/types/trace';
import type { ClaimRecord, InvestigationReadIpcResult } from '@shared/types/renderdocInvestigation';

const data = vi.hoisted(() => ({ read: vi.fn(), media: vi.fn() }));
vi.mock('../../hooks/conversationPreview', () => ({ resolveConversationMedia: data.media }));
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
const reportVersion = (artifactId: string, letter: string) => `${artifactId}#${letter.repeat(64)}`;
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
  useWorkflowStore.getState().reset();
  opened.length = 0;
  data.read.mockReset();
  data.media.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function render(content: string, options: { streaming?: boolean; request?: ComposerRequest | null } = {}) {
  const tree = createElement(InvestigationReaderContext.Provider, {
    value: (request: InvestigationReaderRequest) => opened.push(request),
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

const buttonNamed = (key: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.startsWith(key));

function publishVisualRevisions(visualByReportVersion: Record<string, string>): void {
  useWorkflowStore.getState().setSessionTracePresentation('session-a', {
    sessionId: 'session-a',
    rightPanel: {
      artifacts: {
        rows: [],
        totalCount: 0,
        storeDegraded: false,
        surfaceRevisions: { graph: 'graph', visualByReportVersion },
      },
    },
  } as unknown as SessionTracePresentation);
}

it('turns a lone report link in a finished answer into its card and sends the visual report request for it', async () => {
  data.read.mockResolvedValue(reportRead);
  const send = vi.fn().mockResolvedValue({ status: 'accepted' });
  await render(`Cascades halved the shadow pass.\n\n[Report](${REPORT})\n\nSee also [the trial](${EXPERIMENT}).`, {
    request: { busy: false, missionProfile: false, send },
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

  await render(`[Report](${REPORT})`, { request: { busy: false, missionProfile: true, send: vi.fn() } });
  expect(buttonNamed('investigationReader.card.generateVisualReport')!.disabled).toBe(true);
  expect(document.body.textContent).toContain('investigationReader.card.generateNeedsGeneral');
});

it('refreshes only for a visual report bound to the exact report version, keeping the previous card while it reads', async () => {
  data.read.mockResolvedValue(reportRead);
  await render(`[Report](${REPORT})`);
  expect(document.querySelector('.investigation-result-card-headline')).not.toBeNull();

  // An earlier test may have read this version already; the card cache outlives a test's mount.
  const readsBefore = data.read.mock.calls.length;
  const wrongVersion = { [reportVersion('report-1', 'd')]: 'wrong-version' };
  await act(async () => publishVisualRevisions(wrongVersion));
  expect(data.read).toHaveBeenCalledTimes(readsBefore);

  let resolve: (result: InvestigationReadIpcResult) => void = () => undefined;
  data.read.mockReturnValue(new Promise((done) => (resolve = done)));
  await act(async () => publishVisualRevisions({ ...wrongVersion, [reportVersion('report-1', 'a')]: 'bound-visual' }));
  expect(data.read).toHaveBeenCalledTimes(readsBefore + 1);
  expect(document.querySelector('.investigation-result-card-headline')).not.toBeNull();

  data.media.mockResolvedValue({ dataUrl: 'data:image/png;base64,AA==', kind: 'image' });
  const visualReport = {
    artifactId: 'visual-1',
    contentHash: hashOf('c'),
    title: 'Shadow cascades, laid out',
    mission: 'optimizer' as const,
    report: { artifactId: 'report-1', expectedHash: hashOf('a') },
    reportCurrent: true,
    highlights: ['frame', 'comparison'],
    surface: {
      kind: 'canvas' as const,
      root: 'page',
      nodes: {
        page: { type: 'stack' as const, children: ['frame', 'comparison', 'why'] },
        comparison: {
          type: 'imageCompare' as const,
          title: 'Before and after',
          before: { uri: 'session://tool-outputs/image-' + 'a'.repeat(64) + '.png', expectedHash: hashOf('a') },
          after: { uri: 'session://tool-outputs/image-' + 'b'.repeat(64) + '.png', expectedHash: hashOf('b') },
        },
        frame: {
          type: 'stat' as const,
          label: 'Median frame time',
          value: { value: 0.016, format: 'seconds' as const },
          compareTo: { value: 0.021, format: 'seconds' as const },
        },
        why: { type: 'heading' as const, text: 'Why the shadow pass shrank' },
      },
    },
  };
  await act(async () => resolve({ ...reportRead, visualReport }));
  const card = document.querySelector('[data-testid="investigation-result-card"]')!;
  // Only the highlights stand in the card; the rest of the tree is the visual report's.
  expect(card.querySelector('.investigation-result-card-highlights')?.textContent).toContain('Median frame time');
  expect(card.textContent).not.toContain('Why the shadow pass shrank');
  expect(card.querySelector('.investigation-result-card-highlights [role=slider]')).not.toBeNull();
  expect(card.querySelector('.investigation-result-card-headline')).toBeNull();

  await act(async () => buttonNamed('investigationReader.card.openVisualReport')!.click());
  expect(opened).toEqual([expect.objectContaining({ artifactId: 'report-1', page: 'visual' })]);
});

it('keeps the current report card across remounts after an older visual revision answers late', async () => {
  const artifactId = 'report-late';
  const contentHash = hashOf('f');
  const content = `[Report](${linkTo(artifactId, contentHash)})`;
  const read = (title: string): InvestigationReadIpcResult => ({
    ...reportRead,
    manifest: { ...manifestOf(artifactId, 'report', contentHash), title },
  });
  let resolveOld!: (result: InvestigationReadIpcResult) => void;
  data.read
    .mockReturnValueOnce(new Promise<InvestigationReadIpcResult>((resolve) => (resolveOld = resolve)))
    .mockResolvedValue(read('Current report'));
  act(() => publishVisualRevisions({ [reportVersion(artifactId, 'f')]: 'old' }));
  await render(content);

  await act(async () => {
    publishVisualRevisions({ [reportVersion(artifactId, 'f')]: 'current' });
  });
  expect(document.body.textContent).toContain('Current report');

  await act(async () => resolveOld(read('Stale report')));
  await render('A different reply');
  await render(content);
  expect(document.body.textContent).toContain('Current report');
  expect(document.body.textContent).not.toContain('Stale report');
  expect(data.read).toHaveBeenCalledTimes(2);
});

it('keeps user decisions about unchecked work out of result-card verification counts', async () => {
  data.read.mockResolvedValue({
    ...reportRead,
    manifest: manifestOf('report-waived', 'report', hashOf('e')),
    record: {
      ...(reportRead.record as object),
      waivedChecks: [{ check: 'independent_verifier', reason: 'User stopped early', userMessageId: 'msg-1' }],
    },
  } as unknown as InvestigationReadIpcResult);
  const WAIVED_REPORT = `session://investigation/records/report-waived.json#${hashOf('e')}`;
  await render(`[Draft report](${WAIVED_REPORT})`);
  const card = document.querySelector('[data-testid="investigation-result-card"]');
  const badges = [...(card?.querySelectorAll('.ui-badge') ?? [])].map((badge) => badge.textContent);
  expect(badges).toHaveLength(3);
  expect(badges.filter((label) => label?.includes('investigationReader.card.verificationCount'))).toHaveLength(2);
});

it('turns a completed image paragraph into one stable, hash-bound comparison while streaming', async () => {
  const uri = (letter: string) => 'session://tool-outputs/image-' + letter.repeat(64) + '.png';
  const pair = '[Before](' + uri('c') + ') · [After](' + uri('d') + ')';
  data.media.mockResolvedValue({ dataUrl: 'data:image/png;base64,AA==', kind: 'image' });
  await render(pair, { streaming: true });
  expect(data.media).not.toHaveBeenCalled();
  const answer = pair + '\n\n**建议先验证这处修法：**让局部光保持精度。';
  await render(answer, { streaming: true });
  expect(data.media).toHaveBeenCalledTimes(2);
  for (const letter of ['c', 'd'])
    expect(data.media).toHaveBeenCalledWith({ sessionId: 'session-a', src: uri(letter), expectedHash: hashOf(letter) });
  const slider = document.querySelector('.answer-comparison [role=slider]');
  expect(slider).not.toBeNull();
  await render(answer);
  expect(document.querySelector('.answer-comparison [role=slider]')).toBe(slider);
  expect(document.querySelector('strong')?.textContent).toContain('建议先验证这处修法');
  expect(document.body.textContent).not.toContain('**');
  await render('See ' + pair);
  expect(document.querySelector('.answer-comparison')).toBeNull();
  expect(data.media).toHaveBeenCalledTimes(2);
});

it('uses the following pinned record for a repeated trailing caption and never merges different records', async () => {
  data.read.mockResolvedValue(reportRead);
  const sentence = '已恢复。[完整调查报告](' + REPORT.split('#')[0] + ')';
  await render(sentence + '\n\n[调查报告](' + REPORT + ')');
  expect(document.querySelector('.markdown-body > p')?.textContent).toBe('已恢复。');
  expect(document.querySelectorAll('.investigation-result-card')).toHaveLength(1);
  await render(sentence + '\n\n[调查报告](' + EXPERIMENT + ')');
  expect(document.querySelector('.markdown-body > p')?.textContent).toBe('已恢复。完整调查报告');
});
