// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionWorkspaceSchema } from '@shared/types/sessionWorkspace';
import { attachWorkspace, useWorkspaceStore } from '../../stores/workspaceStore';
import { WorkspaceContext, ReadingInTab } from '../../lib/workspace';
import { ContextReportTab } from './ContextReportTab';
import { useContextPanelOpener } from './contextPanelHost';
import { ContextPanelProvider } from './ContextPanelProvider';
import { ContextUsageIndicator } from './ContextUsageIndicator';
import type { ContextComposition, ContextNode, ContextRequestRef } from '@shared/types/contextComposition';
import type { RunContextUsageSummary } from '@shared/types/session';

const data = vi.hoisted(() => ({
  sessionId: 'session',
  snapshotAt: 1,
  getContextComposition: vi.fn(),
  getContextNodeText: vi.fn(),
}));
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ lastKnownUsage: { snapshotAt: data.snapshotAt } }),
}));
vi.mock('../../hooks/useElectronApi', () => {
  const api = {
    workflow: {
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
          count: 1,
          kind: 'turn',
          category: 'conversation',
          tokens: 40_000,
          turn: 1,
          name: 'Why is the hair black',
          children: [
            node({ id: 'call:1', kind: 'tool-call', category: 'conversation', name: 'artifact_read', preview: '{}' }),
          ],
        }),
        node({
          id: 'turn:2',
          kind: 'turn',
          category: 'conversation',
          turn: 2,
          count: 2,
          children: [
            node({ id: 'user:2', kind: 'user-message', category: 'conversation', preview: 'Follow up' }),
            node({ id: 'reply:2', kind: 'assistant-text', category: 'conversation', preview: 'Answer' }),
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
  const openReportTab = useContextPanelOpener(data.sessionId);
  return createElement('button', { type: 'button', className: 'opener', onClick: openReportTab }, 'Open');
}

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
  if (current?.sessionId !== data.sessionId) return null;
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

  return createElement(
    WorkspaceContext.Provider,
    { value: current.actions },
    createElement(ContextUsageIndicator, overview),
    createElement(Opener),
    tab?.kind === 'context'
      ? createElement(
          ReadingInTab.Provider,
          { value: true },
          createElement(ContextReportTab, { actions: current.actions, tab }),
        )
      : null,
  );
}
const render = (detailsExpanded = true) =>
  act(async () =>
    root.render(
      createElement(ContextPanelProvider, {
        toolLabel,
        children: createElement(Session, { key: data.sessionId, detailsExpanded }),
      }),
    ),
  );

function expectReportTab() {
  expect(panel()!.getAttribute('role')).toBe('region');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(indicator().getAttribute('aria-expanded')).toBe('false');
}

const panel = () =>
  document.querySelector<HTMLElement>('[data-testid="context-report"]') ??
  document.querySelector<HTMLElement>('[data-testid="context-breakdown"]');
const title = () => panel()!.querySelector<HTMLElement>('.ui-reading-sheet-title')!;
const page = () => panel()!;
const indicator = () => host.querySelector<HTMLButtonElement>('[data-testid="composer-usage-indicator"]')!;
const press = async (button: HTMLElement) => {
  button.focus();
  await act(async () => button.click());
};
const buttonNamed = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === text)!;
const legendRow = (id: string) =>
  [...page().querySelectorAll<HTMLButtonElement>('button.context-breakdown-row')].find(
    (row) => row.dataset.contextCategory === id,
  )!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query }));
  data.sessionId = 'session';
  data.snapshotAt = 1;
  data.getContextComposition
    .mockReset()
    .mockImplementation(async ({ request }: { request?: ContextRequestRef }) => composition(request ?? secondRequest));
  data.getContextNodeText.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('goes straight from a category to its expanded items in the report tab', async () => {
  await render();
  await press(indicator());
  expect(title().textContent).toBe('contextBreakdown.title');

  await press(legendRow('tools'));

  expect(title().textContent).toBe('contextComposition.title');
  expectReportTab();
  expect(data.getContextComposition).toHaveBeenCalledWith({ sessionId: 'session' });
  const tools = page().querySelector<HTMLButtonElement>('[data-node-id="tools"] > button')!;
  expect(tools.getAttribute('aria-expanded')).toBe('true');
  const names = [...page().querySelectorAll('[data-node-id="tools"] .context-explorer-label')].map(
    (label) => label.textContent,
  );
  expect(names).toEqual(['contextBreakdown.category.tools', 'Run command', 'Read file']);
  expect(page().querySelector('[data-node-id="tools"] .context-explorer-body')?.firstElementChild?.tagName).toBe('UL');
  expect(page().textContent).not.toContain('artifact_read');
  expect(document.activeElement).toBe(tools);
});

it('reuses the same tab across entry points and leaves keyboard focus on the tab strip when reselected', async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
  const actions = useWorkspaceStore.getState().current!.actions;
  await act(async () => actions.select('chat'));
  await press(indicator());
  await press(panel()!.querySelector<HTMLButtonElement>('[data-testid="context-panel-open-report"]')!);
  expectReportTab();
  expect(useWorkspaceStore.getState().current!.value.tabs).toHaveLength(1);
  expect(title().textContent).toBe('contextComposition.title');
  await act(async () => actions.select('chat'));
  const strip = document.createElement('div');
  strip.setAttribute('role', 'tablist');
  const button = document.createElement('button');
  strip.append(button);
  host.append(strip);
  button.focus();
  await act(async () => actions.select('context'));
  expect(document.activeElement).toBe(button);
  expect(title().textContent).toBe('contextComposition.title');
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
  await press(buttonNamed(page(), 'contextComposition.expandAll'));
  expect(page().querySelector('[data-node-id="call:1"] > button')?.getAttribute('aria-expanded')).toBe('true');
  expect(data.getContextNodeText).toHaveBeenCalledTimes(1);
});

const openReport = async () => {
  await render();
  await press(host.querySelector<HTMLButtonElement>('.opener')!);
};
const nodeButton = (id: string) => page().querySelector<HTMLButtonElement>(`[data-node-id="${id}"] > button`)!;

it('reads one snapshot and keeps sibling turns open across tab switches', async () => {
  await openReport();
  expectReportTab();
  expect(data.getContextComposition).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session' });

  expect(nodeButton('conversation').querySelector('.context-explorer-count')?.textContent).toBe('3');
  await press(nodeButton('turn:1'));
  await press(nodeButton('turn:2'));
  const actions = useWorkspaceStore.getState().current!.actions;
  await act(async () => actions.select('chat'));
  await act(async () => actions.select('context'));
  expect(nodeButton('turn:1').getAttribute('aria-expanded')).toBe('true');
  expect(nodeButton('turn:2').getAttribute('aria-expanded')).toBe('true');
  expect(nodeButton('call:1').textContent).toContain('Read file');
  expect(page().querySelector('table')).toBeNull();
  expect(page().querySelector('.context-composition-toolbar')!.querySelectorAll('button')).toHaveLength(1);
});

it('keeps the workspace writable when expanding a long conversation', async () => {
  const report = composition(secondRequest);
  const conversation = report.categories.find((category) => category.id === 'conversation')!;
  conversation.children = Array.from({ length: 210 }, (_, i) =>
    node({
      kind: 'turn',
      category: 'conversation',
      id: 'conversation/turn' + (i + 1),
      turn: i + 1,
      preview: 'Message',
    }),
  );
  data.getContextComposition.mockResolvedValue(report);
  await openReport();
  await press(buttonNamed(page(), 'contextComposition.collapseAll'));
  await press(buttonNamed(page(), 'contextComposition.expandAll'));
  const workspace = useWorkspaceStore.getState().current!;
  expect(sessionWorkspaceSchema.safeParse(workspace.value).success).toBe(true);
  await act(async () => workspace.actions.select('chat'));
  await act(async () => workspace.actions.select('context'));
  expect(nodeButton('conversation/turn210').getAttribute('aria-expanded')).toBe('true');
});

it('ignores a late snapshot and shows the latest revision without clearing the tree while waiting', async () => {
  await openReport();
  const late = Promise.withResolvers<ContextComposition>();
  data.getContextComposition.mockReturnValueOnce(late.promise);
  data.snapshotAt++;
  await render();
  expect(nodeButton('turn:1')).toBeTruthy();
  data.snapshotAt++;
  data.getContextComposition.mockResolvedValueOnce({ ...composition(secondRequest), occupiedTokens: 70000 });
  await render();
  await act(async () => late.resolve(composition(firstRequest)));
  expect(page().querySelector('.context-composition-used')!.textContent).toContain('70');
});

it('never shows the preceding session while the new session loads', async () => {
  await openReport();
  data.sessionId = 'other';
  data.getContextComposition.mockResolvedValueOnce(null);
  await openReport();
  expect(page().querySelector('.context-explorer')).toBeNull();
  expect(page().textContent).toContain('contextComposition.empty');
});
