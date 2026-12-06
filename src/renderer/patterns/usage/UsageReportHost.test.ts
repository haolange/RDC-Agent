// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerRequestContext, type ComposerRequest } from '../composerRequestContext';
import { ContextUsageIndicator } from '../ContextUsageIndicator';
import { UsageReportHost } from './UsageReportHost';
import { useUsageReport } from './usageReportContext';
import type { UsageCallView, UsageReport } from '@shared/types/usageReport';

const data = vi.hoisted(() => ({
  sessionId: 'session',
  snapshotAt: 1,
  getUsageReport: vi.fn(),
}));
vi.mock('../../stores/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) => select({ currentSessionId: data.sessionId }),
}));
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ lastKnownUsage: { snapshotAt: data.snapshotAt } }),
}));
vi.mock('../../hooks/useElectronApi', () => {
  const api = { workflow: { getUsageReport: data.getUsageReport } };
  return { useElectronApi: () => api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key}(${Object.values(params).join('|')})` : key,
    language: 'en',
  }),
}));

const call = (overrides: Partial<UsageCallView>): UsageCallView => ({
  at: Date.UTC(2026, 11, 6, 9, 30),
  scope: 'turn',
  agentId: 'general',
  modelId: 'model',
  inputTokens: 40_000,
  outputTokens: 1_200,
  tools: [],
  occupancy: 0.4,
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
        call({ tools: ['shell', 'shell', 'subagent'] }),
        call({ scope: 'subagent', agentId: 'analyzer', inputTokens: 30_000, tools: ['artifact_read'] }),
        call({ scope: 'compaction', inputTokens: 20_000, outputTokens: 0, tokensBefore: 50_000, tokensAfter: 9_000 }),
      ],
    },
  ],
  background: [call({ scope: 'subagent', agentId: 'reviewer', inputTokens: 5_000, occupancy: null })],
  agents: [
    { agentId: 'general', calls: 2, inputTokens: 60_000, outputTokens: 1_200 },
    { agentId: 'analyzer', calls: 1, inputTokens: 30_000, outputTokens: 1_200 },
  ],
  totals: { calls: 4, compactions: 1, inputTokens: 95_000, outputTokens: 3_600 },
});

function Opener({ sessionId }: { sessionId: string }) {
  const open = useUsageReport();
  return createElement('button', { type: 'button', className: 'opener', onClick: () => open?.(sessionId) }, 'Open');
}

const composer: ComposerRequest = { busy: false, missionProfile: false, send: vi.fn() };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = () =>
  act(async () =>
    root.render(
      createElement(
        ComposerRequestContext.Provider,
        { value: composer },
        createElement(UsageReportHost, null, createElement(Opener, { sessionId: data.sessionId })),
      ),
    ),
  );
const sheet = () => document.querySelector<HTMLElement>('[data-testid="usage-report"]');
const open = async () => {
  await render();
  await act(async () => host.querySelector<HTMLButtonElement>('.opener')!.click());
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.sessionId = 'session';
  data.snapshotAt = 1;
  data.getUsageReport.mockReset().mockResolvedValue(report());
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

it('opens a turn onto its context and every call it made, delegated and compacted, with background tasks apart', async () => {
  await open();
  expect(data.getUsageReport).toHaveBeenCalledWith({ sessionId: 'session' });
  const rows = [...sheet()!.querySelectorAll<HTMLElement>('[data-testid="usage-turn"]')];
  expect(rows.map((row) => row.querySelector('.usage-turn-label')!.textContent)).toEqual([
    'usageReport.turn(1)',
    'usageReport.background',
  ]);
  const head = rows[0]!.querySelector<HTMLButtonElement>('.usage-turn-head')!;
  expect(head.getAttribute('aria-expanded')).toBe('false');

  await act(async () => head.click());

  expect(head.getAttribute('aria-expanded')).toBe('true');
  const calls = [...rows[0]!.querySelectorAll('.usage-call-table tbody tr')].map((row) => row.textContent);
  expect(calls).toHaveLength(3);
  expect(calls[0]).toContain('shell ×2, subagent');
  expect(calls[1]).toContain('usageReport.scope.subagent');
  expect(calls[1]).toContain('analyzer');
  expect(calls[2]).toContain('usageReport.compacted(50K|9K)');
  expect(rows[0]!.querySelectorAll('.usage-turn-detail .context-breakdown-bar-segment')).toHaveLength(2);
});

it('asks the agent to analyze the report through the Composer, the figures turn by turn in the prompt', async () => {
  await open();
  const ask = [...sheet()!.querySelectorAll<HTMLButtonElement>('.surface-action button')].find(
    (button) => button.textContent === 'usageReport.ask',
  )!;

  await act(async () => ask.click());

  expect(composer.send).toHaveBeenCalledWith(
    'session',
    expect.stringMatching(/^usageReport\.askPrompt\(turn 1: 3 calls.*tools shell ×2, subagent.*compacted 1×/),
  );
});

it('keeps the report on screen while a newer call reads it again, then shows the newer one', async () => {
  await open();
  let release: (value: UsageReport) => void = () => undefined;
  data.getUsageReport.mockReturnValue(new Promise<UsageReport>((resolve) => (release = resolve)));
  data.snapshotAt = 2;

  await render();

  expect(sheet()!.querySelector('[role="status"]')).toBeNull();
  expect(sheet()!.querySelectorAll('[data-testid="usage-turn"]')).toHaveLength(2);
  await act(async () => release({ ...report(), background: [] }));
  expect(sheet()!.querySelectorAll('[data-testid="usage-turn"]')).toHaveLength(1);
});

it('closes when the workbench moves to another session', async () => {
  await open();
  expect(sheet()).not.toBeNull();
  data.sessionId = 'other';
  await render();
  expect(sheet()).toBeNull();
});

it('takes the context breakdown’s place from its button, and on close returns focus to the usage indicator', async () => {
  await act(async () =>
    root.render(
      createElement(
        UsageReportHost,
        null,
        createElement(ContextUsageIndicator, {
          usage: null,
          prepared: null,
          phase: 'idle',
          selectedProfile: null,
          detailsExpanded: false,
          onDetailsExpandedChange: () => undefined,
        }),
      ),
    ),
  );
  const indicator = host.querySelector<HTMLButtonElement>('[data-testid="composer-usage-indicator"]')!;
  const press = async (button: HTMLButtonElement) => {
    button.focus();
    await act(async () => button.click());
  };
  await press(indicator);
  await press(document.querySelector<HTMLButtonElement>('[data-testid="context-breakdown-open-report"]')!);

  expect(indicator.getAttribute('aria-expanded')).toBe('false');
  expect(data.getUsageReport).toHaveBeenCalledWith({ sessionId: 'session' });
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(sheet()).toBeNull();
  expect(document.activeElement).toBe(indicator);
});
