// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachWorkspace, useWorkspaceStore } from '../../stores/workspaceStore';
import { WorkspaceContext, ReadingInTab } from '../../lib/workspace';
import { ComposerRequestContext, type ComposerRequest } from '../composerRequestContext';
import { UsageTab } from './ContextPanel';
import { useContextPanelOpener } from './contextPanelHost';
import { ContextPanelProvider } from './ContextPanelProvider';
import { ContextUsageIndicator } from './ContextUsageIndicator';
import type { ContextComposition, ContextNode, ContextRequestRef } from '@shared/types/contextComposition';
import type { RunContextUsageSummary } from '@shared/types/session';
import type { UsageCallView, UsageReport } from '@shared/types/usageReport';

const data = vi.hoisted(() => ({
  sessionId: 'session',
  snapshotAt: 1,
  getUsageReport: vi.fn(),
  getContextComposition: vi.fn(),
  getContextNodeText: vi.fn(),
}));
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ lastKnownUsage: { snapshotAt: data.snapshotAt } }),
}));
vi.mock('../../hooks/useElectronApi', () => {
  const api = {
    workflow: {
      getUsageReport: data.getUsageReport,
      getContextComposition: data.getContextComposition,
      getContextNodeText: data.getContextNodeText,
    },
  };
  return { useElectronApi: () => api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}(${Object.values(params).join('|')})` : key,
    language: 'en',
  }),
}));

/** The names the transcript gives tools; the panel must never show the wire ids beside them. */
const TOOL_NAMES: Record<string, string> = { shell: 'Run command', subagent: 'Delegate', artifact_read: 'Read file' };
const toolLabel = (toolName: string) => TOOL_NAMES[toolName] ?? `unnamed ${toolName}`;

const firstRequest: ContextRequestRef = { scopeId: 'session', turnKey: 'run-1', requestId: 'request-1' };
const secondRequest: ContextRequestRef = { scopeId: 'session', turnKey: 'run-1', requestId: 'request-2' };

const call = (overrides: Partial<UsageCallView>): UsageCallView => ({
  at: Date.UTC(2026, 11, 6, 9, 30),
  scope: 'turn',
  agentId: 'general',
  modelId: 'model',
  inputTokens: 40_000,
  outputTokens: 1_200,
  tools: [],
  occupancy: 0.4,
  request: null,
  ...overrides,
});

const report = (): UsageReport => ({
  turns: [
    {
      runKey: 'run-1',
      startedAt: Date.UTC(2026, 11, 6, 9, 30),
      inputTokens: 90_000,
      outputTokens: 2_400,
      peakOccupancy: 0.5,
      breakdown: [
        { id: 'system_prompt', tokens: 8_000 },
        { id: 'conversation', tokens: 42_000 },
        { id: 'free', tokens: 50_000 },
      ],
      promptBudgetTokens: 100_000,
      calls: [
        call({ tools: ['shell', 'shell', 'subagent'], request: firstRequest }),
        call({ scope: 'subagent', agentId: 'analyzer', inputTokens: 30_000, tools: ['artifact_read'] }),
        call({ scope: 'compaction', inputTokens: 20_000, outputTokens: 0, tokensBefore: 50_000, tokensAfter: 9_000 }),
        call({ request: secondRequest }),
      ],
    },
  ],
  background: [call({ scope: 'subagent', agentId: 'reviewer', inputTokens: 5_000, occupancy: null })],
  agents: [
    { agentId: 'general', calls: 3, inputTokens: 100_000, outputTokens: 2_400 },
    { agentId: 'analyzer', calls: 1, inputTokens: 30_000, outputTokens: 1_200 },
  ],
  totals: { calls: 5, compactions: 1, inputTokens: 135_000, outputTokens: 4_800 },
});

const node = (overrides: Partial<ContextNode> & Pick<ContextNode, 'id' | 'kind' | 'category'>): ContextNode => ({
  tokens: 1_000,
  ...overrides,
});

const composition = (request: ContextRequestRef): ContextComposition => ({
  request,
  createdAt: '2026-12-06T09:30:00.000Z',
  agentId: 'general',
  providerId: 'provider',
  modelId: 'model',
  occupiedTokens: 50_000,
  promptBudgetTokens: 100_000,
  contextWindowTokens: 100_000,
  calibrated: true,
  delegates: ['analyzer'],
  categories: [
    node({
      id: 'system_prompt',
      kind: 'category',
      category: 'system_prompt',
      tokens: 8_000,
      count: 1,
      children: [
        node({
          id: 'core:contract',
          kind: 'segment',
          category: 'system_prompt',
          tokens: 8_000,
          name: 'Core contract',
          segmentId: 'core:contract.md',
          preview: 'You investigate captures.',
          hasMore: true,
        }),
      ],
    }),
    node({
      id: 'tools',
      kind: 'category',
      category: 'tools',
      tokens: 2_000,
      count: 2,
      children: [
        node({ id: 'tool:shell', kind: 'tool', category: 'tools', tokens: 1_200, name: 'shell', preview: '{}' }),
        node({ id: 'tool:read', kind: 'tool', category: 'tools', tokens: 800, name: 'artifact_read', preview: '{}' }),
      ],
    }),
    node({
      id: 'conversation',
      kind: 'category',
      category: 'conversation',
      tokens: 40_000,
      count: 1,
      children: [
        node({
          id: 'turn:1',
          kind: 'turn',
          category: 'conversation',
          tokens: 40_000,
          turn: 1,
          name: 'Why is the hair black',
          children: [
            node({ id: 'call:1', kind: 'tool-call', category: 'conversation', name: 'artifact_read', preview: '{}' }),
          ],
        }),
      ],
    }),
  ],
});

const usage = {
  runId: 'run-1',
  providerId: 'provider',
  modelId: 'model',
  usagePercent: 50,
  promptBudgetTokens: 100_000,
  contextWindowTokens: 100_000,
  maxOutputTokens: 0,
  compactionThresholdTokens: 80_000,
  inputTokens: 50_000,
  outputTokens: 0,
  totalTokens: 50_000,
  occupiedTokens: 50_000,
  breakdown: [
    { id: 'system_prompt', tokens: 8_000 },
    { id: 'tools', tokens: 2_000, count: 2 },
    { id: 'conversation', tokens: 40_000, count: 1 },
    { id: 'free', tokens: 50_000 },
  ],
  snapshotAt: 1,
} as RunContextUsageSummary;

function Opener() {
  const openTurns = useContextPanelOpener(data.sessionId);
  return createElement('button', { type: 'button', className: 'opener', onClick: openTurns }, 'Open');
}

const composer: ComposerRequest = { busy: false, missionProfile: false, send: vi.fn() };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function Session({ detailsExpanded }: { detailsExpanded: boolean }) {
  const current = useWorkspaceStore((s) => s.current);
  useLayoutEffect(
    () =>
      attachWorkspace(
        data.sessionId,
        {
          readWorkspace: async () => ({ workspace: null, attachments: [] }),
          saveWorkspace: vi.fn().mockResolvedValue(undefined),
        },
        (error) => {
          throw error;
        },
      ),
    [],
  );
  if (!current) return null;
  const tab = current.value.tabs.find((item) => item.kind === current.value.active);
  const overview = {
    usage,
    prepared: null,
    phase: 'actual' as const,
    stale: false,
    estimated: false,
    selectedProfile: null,
    detailsExpanded,
    onDetailsExpandedChange: () => undefined,
  };
  const close = current.actions.close;
  return createElement(
    WorkspaceContext.Provider,
    { value: current.actions },
    createElement(ContextUsageIndicator, overview),
    createElement(Opener),
    tab?.kind === 'context'
      ? createElement(
          ReadingInTab.Provider,
          { value: true },
          createElement(UsageTab, { sessionId: data.sessionId, onClose: close }),
        )
      : null,
  );
}
const render = (detailsExpanded = true) =>
  act(async () =>
    root.render(
      createElement(ContextPanelProvider, {
        toolLabel,
        children: createElement(
          ComposerRequestContext.Provider,
          { value: composer },
          createElement(Session, { key: data.sessionId, detailsExpanded }),
        ),
      }),
    ),
  );

function expectReportTab() {
  expect(panel()!.getAttribute('role')).toBe('region');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(indicator().getAttribute('aria-expanded')).toBe('false');
}

const panel = () =>
  document.querySelector<HTMLElement>('[data-testid="context-request-detail"]') ??
  document.querySelector<HTMLElement>('[data-testid="context-breakdown"]');
const title = () => panel()!.querySelector<HTMLElement>('.ui-reading-sheet-title')!;
/** The page on top: the only one neither hidden below nor leaving. */
const page = () =>
  panel()!.querySelector<HTMLElement>('.ui-page-stack-page:not([hidden]):not(.is-leaving)') ?? panel()!;
const indicator = () => host.querySelector<HTMLButtonElement>('[data-testid="composer-usage-indicator"]')!;
const press = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const escape = () => act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
const buttonNamed = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === text)!;
const legendRow = (id: string) =>
  [...page().querySelectorAll<HTMLButtonElement>('button.context-breakdown-row')].find(
    (row) => row.dataset.contextOrigin === `legend:${id}`,
  )!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query }));
  data.sessionId = 'session';
  data.snapshotAt = 1;
  data.getUsageReport.mockReset().mockResolvedValue(report());
  data.getContextComposition
    .mockReset()
    .mockImplementation(async ({ request }: { request?: ContextRequestRef }) => composition(request ?? secondRequest));
  data.getContextNodeText.mockReset();
  vi.mocked(composer.send).mockReset().mockResolvedValue({ status: 'accepted' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('opens a category from the overview onto its items, and going back returns focus to that row', async () => {
  await render();
  await press(indicator());
  expect(title().textContent).toBe('contextBreakdown.title');

  await press(legendRow('tools'));

  expect(title().textContent).toBe('contextComposition.title');
  expect(panel()!.getAttribute('role')).toBe('dialog');
  expect(document.activeElement).toBe(title());
  expect(data.getContextComposition).toHaveBeenCalledWith({ sessionId: 'session' });
  const tools = page().querySelector<HTMLButtonElement>('[data-node-id="tools"] > button')!;
  expect(tools.getAttribute('aria-expanded')).toBe('true');
  const names = [...page().querySelectorAll('[data-node-id="tools"] .context-explorer-label')].map(
    (label) => label.textContent,
  );
  expect(names).toEqual(['contextBreakdown.category.tools', 'Run command', 'Read file']);
  expect(page().querySelector('[data-node-id="tools"] .context-explorer-body')?.firstElementChild?.tagName).toBe('UL');
  expect(page().textContent).not.toContain('artifact_read');
  expect(page().querySelector('.context-composition-facts')?.textContent).toContain('General');

  await press(panel()!.querySelector<HTMLButtonElement>('.ui-reading-sheet-back')!);

  expect(title().textContent).toBe('contextBreakdown.title');
  expect(document.activeElement).toBe(legendRow('tools'));
});

it('reuses the same tab across entry points and leaves keyboard focus on the tab strip when reselected', async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
  const actions = useWorkspaceStore.getState().current!.actions;
  await act(async () => actions.select('chat'));
  await press(indicator());
  await press(panel()!.querySelector<HTMLButtonElement>('[data-testid="context-panel-open-turns"]')!);
  expectReportTab();
  expect(useWorkspaceStore.getState().current!.value.tabs).toHaveLength(1);
  expect(title().textContent).toBe('usageReport.title');
  await act(async () => actions.select('chat'));
  const strip = document.createElement('div');
  strip.setAttribute('role', 'tablist');
  const button = document.createElement('button');
  strip.append(button);
  host.append(strip);
  button.focus();
  await act(async () => actions.select('context'));
  expect(document.activeElement).toBe(button);
  expect(title().textContent).toBe('usageReport.title');
  expect(panel()!.querySelector('.ui-reading-sheet-back')).toBeNull();
});

it('shows an unavailable breakdown for an older request without suggesting a retry', async () => {
  data.getContextComposition.mockReset().mockRejectedValue(new Error('STORAGE_SCHEMA: 001-request-2.json'));
  await render();
  await press(indicator());
  await press(legendRow('tools'));

  expect(page().textContent).toContain('contextComposition.earlierFormat');
  expect(page().textContent).not.toContain('app.error.loadFailed');
});

it('opens turns directly, keeps request detail temporary and closes without an overview page', async () => {
  await render();
  await press(indicator());
  await press(panel()!.querySelector<HTMLButtonElement>('[data-testid="context-panel-open-turns"]')!);
  expectReportTab();
  expect(title().textContent).toBe('usageReport.title');
  expect(data.getContextComposition).not.toHaveBeenCalled();
  await press(page().querySelector<HTMLButtonElement>('.usage-turn-head')!);
  await press(page().querySelector<HTMLButtonElement>('.usage-call-open')!);
  expect(panel()!.getAttribute('role')).toBe('dialog');
  expect(title().textContent).toBe('contextComposition.title');
  expect(document.querySelector('[role=region] .usage-call-open')).not.toBeNull();
  await escape();
  expect(title().textContent).toBe('usageReport.title');
  expect(document.activeElement).toBe(page().querySelector('.usage-call-open'));
  await press(panel()!.querySelector<HTMLButtonElement>('[aria-pressed]')!);
  expect(panel()!.classList.contains('is-expanded')).toBe(true);
  await escape();
  expect(panel()!.classList.contains('is-expanded')).toBe(false);
  await escape();
  expect(panel()).toBeNull();
  expect(indicator().getAttribute('aria-expanded')).toBe('false');
});

it('lists every turn and call by the names a person reads, and a call opens what its request carried', async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
  expectReportTab();
  const turns = [...page().querySelectorAll<HTMLElement>('[data-testid="usage-turn"]')];
  expect(turns.map((turn) => turn.querySelector('.usage-turn-label')!.textContent)).toEqual([
    'usageReport.turn(1)',
    'usageReport.background',
  ]);
  await press(turns[0]!.querySelector<HTMLButtonElement>('.usage-turn-head')!);
  const calls = [...turns[0]!.querySelectorAll('.usage-call-table tbody tr')].map((row) => row.textContent);
  expect(calls[0]).toContain('General');
  expect(calls[1]).toContain('Analyzer');
  expect(calls[0]).toContain('Run command ×2, Delegate');
  expect(calls[1]).toContain('Read file');
  expect(calls[2]).toContain('usageReport.compacted(50K|9K)');
  expect(turns[0]!.textContent).not.toMatch(/\b(artifact_read|shell|subagent)\b/u);

  // The turn's context opens whole at its last own request, the one its bar shows.
  await press(turns[0]!.querySelector<HTMLButtonElement>('[data-context-origin="turn:run-1:composition"]')!);
  expect(data.getContextComposition).toHaveBeenLastCalledWith({ sessionId: 'session', request: secondRequest });
  await escape();
  expect(document.activeElement).toBe(turns[0]!.querySelector('[data-context-origin="turn:run-1:composition"]'));

  await press(turns[0]!.querySelectorAll<HTMLButtonElement>('.usage-call-open')[0]!);

  expect(data.getContextComposition).toHaveBeenLastCalledWith({ sessionId: 'session', request: firstRequest });
  expect(page().querySelector('.context-composition-request-label')!.textContent).toBe(
    'contextComposition.request(1|1)',
  );
  const next = panel()!.querySelector<HTMLButtonElement>('[aria-label="contextComposition.next"]')!;
  expect(panel()!.querySelector<HTMLButtonElement>('[aria-label="contextComposition.previous"]')!.disabled).toBe(true);

  let release: (value: ContextComposition) => void = () => undefined;
  data.getContextComposition.mockReturnValueOnce(new Promise<ContextComposition>((resolve) => (release = resolve)));
  await press(next);

  // Until the next request answers, the one shown stays under its own name, and the open rows stay open.
  expect(data.getContextComposition).toHaveBeenLastCalledWith({ sessionId: 'session', request: secondRequest });
  expect(page().querySelector('.context-composition')!.getAttribute('aria-busy')).toBe('true');
  expect(page().querySelector('.context-composition-request-label')!.textContent).toBe(
    'contextComposition.request(1|1)',
  );
  await act(async () => release(composition(secondRequest)));
  expect(page().querySelector('.context-composition')!.getAttribute('aria-busy')).toBe('false');
  expect(page().querySelector('.context-composition-request-label')!.textContent).toBe(
    'contextComposition.request(1|4)',
  );
  expect(next.disabled).toBe(true);
});

it('reads an item’s full text only when asked, and collapses every open row at once', async () => {
  data.getContextNodeText.mockResolvedValue({
    text: 'You investigate captures, frame by frame.',
    offset: 0,
    total: 41,
  });
  await render();
  await press(indicator());
  await press(legendRow('system_prompt'));
  const contract = page().querySelector<HTMLButtonElement>('[data-node-id="core:contract"] > button')!;
  await press(contract);
  expect(page().querySelector('.context-explorer-preview')!.textContent).toBe('You investigate captures.');
  expect(data.getContextNodeText).not.toHaveBeenCalled();

  await press(buttonNamed(page(), 'contextComposition.showFull'));

  expect(data.getContextNodeText).toHaveBeenCalledWith({
    sessionId: 'session',
    request: secondRequest,
    nodeId: 'core:contract',
    offset: 0,
  });
  expect(page().querySelector('.context-explorer-preview')!.textContent).toBe(
    'You investigate captures, frame by frame.',
  );
  expect(buttonNamed(page(), 'contextComposition.readMore')).toBeUndefined();

  await press(buttonNamed(page(), 'contextComposition.collapseAll'));

  expect(page().querySelectorAll('.context-explorer [aria-expanded="true"]')).toHaveLength(0);
  expect(buttonNamed(page(), 'contextComposition.collapseAll').disabled).toBe(true);
});

it('asks the agent to analyse the request through the Composer, the composition in the prompt', async () => {
  await render();
  await press(indicator());
  await press(legendRow('tools'));

  await press(buttonNamed(page(), 'contextComposition.ask'));

  expect(composer.send).toHaveBeenCalledWith(
    'session',
    expect.stringMatching(/^contextComposition\.askPrompt\(model model, agent general, 50000 tokens of a 100000/u),
  );
  expect(vi.mocked(composer.send).mock.calls[0]![1]).toContain('tools 2000: shell 1200; artifact_read 800');
});

it('keeps the turn-by-turn page on screen while a newer call reads it again, then shows the newer one', async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
  let release: (value: UsageReport) => void = () => undefined;
  data.getUsageReport.mockReturnValue(new Promise<UsageReport>((resolve) => (release = resolve)));
  data.snapshotAt = 2;

  await render();

  expect(page().querySelector('[role="status"]')).toBeNull();
  expect(page().querySelectorAll('[data-testid="usage-turn"]')).toHaveLength(2);
  await act(async () => release({ ...report(), background: [] }));
  expect(page().querySelectorAll('[data-testid="usage-turn"]')).toHaveLength(1);
});

it('leaves the previous report behind when switching sessions', async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
  expect(title().textContent).toBe('usageReport.title');

  data.sessionId = 'other';
  await render();
  expect(panel()).toBeNull();
  await press(indicator());

  expect(title().textContent).toBe('contextBreakdown.title');
  expect(panel()!.querySelector('.ui-reading-sheet-back')).toBeNull();
});
