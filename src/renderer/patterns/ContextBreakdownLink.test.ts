// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { RunContextUsageSummary } from '@shared/types/session';

vi.mock('../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const usage = {
  runId: 'run-1',
  providerId: 'provider',
  modelId: 'model',
  usagePercent: 12,
  promptBudgetTokens: 200_000,
  contextWindowTokens: 200_000,
  maxOutputTokens: 0,
  compactionThresholdTokens: 160_000,
  inputTokens: 3_000,
  outputTokens: 0,
  totalTokens: 3_000,
  occupiedTokens: 3_000,
  breakdown: [
    { id: 'system_prompt', tokens: 1_000 },
    { id: 'conversation', tokens: 2_000 },
  ],
  snapshotAt: 1,
} as RunContextUsageSummary;

const segment = (host: ParentNode, id: string) =>
  host.querySelector<HTMLElement>(`.context-breakdown-bar-segment[data-segment="${id}"]`);

const row = (host: ParentNode, id: string) =>
  [...host.querySelectorAll<HTMLElement>('.context-breakdown-row')].find((item) =>
    item.querySelector(`[data-segment="${id}"]`),
  );

const enter = (target: Element) => {
  act(() => {
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
  });
};

it('lights the matching context row and bar segment, and leaves the bar alone for a row that is not on it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { ContextBreakdownContent } = await import('./ContextBreakdownSheet');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        createElement(ContextBreakdownContent, {
          detailsExpanded: true,
          onDetailsExpandedChange: () => undefined,
          prepared: null,
          phase: 'actual',
          usage,
          selectedProfile: null,
          stale: false,
        }),
      ),
    );

    const conversation = segment(host, 'conversation');
    const prompt = segment(host, 'system_prompt');
    expect(conversation).not.toBeNull();
    expect(prompt).not.toBeNull();

    enter(conversation!);
    expect(conversation!.classList.contains('is-active')).toBe(true);
    expect(row(host, 'conversation')?.classList.contains('is-active')).toBe(true);
    expect(prompt!.classList.contains('is-active')).toBe(false);

    enter(row(host, 'system_prompt')!);
    expect(prompt!.classList.contains('is-active')).toBe(true);
    expect(row(host, 'system_prompt')?.classList.contains('is-active')).toBe(true);
    expect(conversation!.classList.contains('is-active')).toBe(false);

    enter(row(host, 'free')!);
    expect(host.querySelector('.context-breakdown-bar-segment.is-active')).toBeNull();
    expect(host.querySelector('.context-breakdown-row.is-active')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
