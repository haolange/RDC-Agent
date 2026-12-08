import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ContextUsageIndicator } from './ContextUsageIndicator';
import type { PreparedTurnContextSummary } from '@shared/types/session';
import type { ContextUsageSelectedProfile } from './contextUsageDisplay';

vi.mock('../../i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('./ContextPanel', () => ({
  ContextPanel: () => null,
}));

vi.mock('./contextPanelHost', () => ({
  useRegisterContextPanel: () => undefined,
}));

const profile = (overrides: Partial<ContextUsageSelectedProfile> = {}): ContextUsageSelectedProfile => ({
  contextWindowTokens: 200_000,
  contextBudgetTokens: 200_000,
  maxOutputTokens: 0,
  compactionThresholdTokens: 160_000,
  ...overrides,
});

describe('ContextUsageIndicator', () => {
  it.each([0, 59, 100])(
    'renders %i percent with clean arc endpoints and keeps the percentage centered',
    (usagePercent) => {
      const html = renderToStaticMarkup(
        React.createElement(ContextUsageIndicator, {
          usage: null,
          phase: 'current',
          selectedProfile: profile(),
          detailsExpanded: false,
          onDetailsExpandedChange: () => undefined,
          prepared: {
            preparedInputTokens: 1,
            uncompactedInputTokens: 1,
            promptBudgetTokens: 100,
            compactionThresholdTokens: 100,
            compactionApplied: false,
            usagePercent,
          } as PreparedTurnContextSummary,
        }),
      );
      const document = html.match(/<circle class="composer-usage-ring-progress"[^>]*>/)![0];
      expect(html).toContain(`>${usagePercent}%</span>`);
      if (usagePercent === 0) expect(document).toContain('visibility="hidden"');
      else expect(document).not.toContain('visibility="hidden"');
      if (usagePercent === 100) {
        expect(document).not.toContain('stroke-dash');
      }
      expect(html).not.toContain('width="36"');
    },
  );
  it('keeps an oversized pre-window estimate pending until actual request usage arrives', () => {
    const html = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: false,
        onDetailsExpandedChange: () => undefined,
        usage: null,
        prepared: {
          preparedInputTokens: 943_100,
          uncompactedInputTokens: 943_100,
          promptBudgetTokens: 272_000,
          compactionThresholdTokens: 217_600,
          usagePercent: 100,
          compactionApplied: false,
        } as PreparedTurnContextSummary,
        phase: 'current',
        selectedProfile: profile({ contextBudgetTokens: 272_000 }),
      }),
    );
    expect(html).toContain('is-pending');
    expect(html).toContain('contextBreakdown.windowPendingAria');
    expect(html).toContain('>…</span>');
    expect(html).not.toContain('>100%</span>');
  });
  it('keeps the ring percent-first without in-ring phase badges', () => {
    const idle = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: null,
        prepared: null,
        phase: 'idle',
        selectedProfile: profile(),
      }),
    );
    expect(idle).toContain('composer-usage-value-number');
    expect(idle).toContain('—');
    expect(idle).not.toContain('composer-usage-value-label');
    expect(idle).not.toContain('preparingBadge');
    expect(idle).not.toContain('contextBreakdown.preparingBadge');
    expect(idle).not.toContain('Prep');

    const preparing = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: null,
        prepared: null,
        phase: 'preparing',
        selectedProfile: profile(),
      }),
    );
    expect(preparing).toContain('…');
    expect(preparing).toContain('is-pending');
    expect(preparing).toContain('data-tooltip="contextBreakdown.preparing"');
    expect(preparing).not.toContain('composer-usage-value-label');

    const actual = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: {
          runId: 'run-1',
          providerId: 'provider',
          modelId: 'model',
          usagePercent: 42,
          promptBudgetTokens: 200_000,
          contextWindowTokens: 200_000,
          maxOutputTokens: 0,
          compactionThresholdTokens: 160_000,
          inputTokens: 84_000,
          outputTokens: 0,
          totalTokens: 84_000,
          occupiedTokens: 84_000,
          breakdown: null,
          snapshotAt: 1,
        },
        prepared: null,
        phase: 'actual',
        selectedProfile: profile(),
      }),
    );
    expect(actual).toContain('42%');
    expect(actual).not.toContain('>Actual<');
  });

  it('shows idle occupancy against the prompt budget rather than the full window', () => {
    const idle = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: null,
        prepared: null,
        phase: 'idle',
        selectedProfile: profile({
          contextWindowTokens: 1_000_000,
          contextBudgetTokens: 1_000_000,
          maxOutputTokens: 384_000,
          compactionThresholdTokens: 800_000,
        }),
      }),
    );
    expect(idle).toContain('data-tooltip="contextBreakdown.noUsageYet"');
    expect(idle).not.toContain('composer-usage-ring-threshold');
  });

  it.each([12, 100])('shows a projected %i percent after the selected model window changes', (usagePercent) => {
    const projected = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: {
          runId: 'run-1',
          providerId: 'provider',
          modelId: 'model',
          usagePercent,
          promptBudgetTokens: 1_000_000,
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 0,
          compactionThresholdTokens: 800_000,
          inputTokens: 115_200,
          outputTokens: 0,
          totalTokens: 115_200,
          occupiedTokens: 115_200,
          breakdown: null,
          snapshotAt: 1,
        },
        prepared: null,
        phase: 'idle',
        selectedProfile: profile({
          contextWindowTokens: 1_000_000,
          contextBudgetTokens: 1_000_000,
          compactionThresholdTokens: 800_000,
        }),
        estimated: true,
      }),
    );
    expect(projected).toContain(`~${usagePercent}%`);
    expect(projected).toContain('is-estimated');
    expect(projected).toContain('data-estimated="true"');
    expect(projected).toContain('data-tooltip="contextBreakdown.projectedAria"');
    expect(projected).not.toContain('composer-usage-value-label');
  });

  it('keeps the preparing ring pending instead of snapping back to a last-actual badge', () => {
    const preparing = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: {
          runId: 'run-1',
          providerId: 'provider',
          modelId: 'model',
          usagePercent: 12,
          promptBudgetTokens: 1_000_000,
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 0,
          compactionThresholdTokens: 800_000,
          inputTokens: 115_200,
          outputTokens: 0,
          totalTokens: 115_200,
          occupiedTokens: 115_200,
          breakdown: null,
          snapshotAt: 1,
        },
        prepared: null,
        phase: 'preparing',
        selectedProfile: profile({
          contextWindowTokens: 1_000_000,
          contextBudgetTokens: 1_000_000,
          compactionThresholdTokens: 800_000,
        }),
        estimated: true,
      }),
    );
    expect(preparing).toContain('…');
    expect(preparing).toContain('is-pending');
    expect(preparing).toContain('data-tooltip="contextBreakdown.preparing"');
    expect(preparing).not.toContain('is-estimated');
    expect(preparing).not.toContain('data-estimated="true"');
  });

  it('does not apply the projected ring while a current prepared request is shown', () => {
    const current = renderToStaticMarkup(
      React.createElement(ContextUsageIndicator, {
        detailsExpanded: true,
        onDetailsExpandedChange: () => undefined,
        usage: {
          runId: 'run-1',
          providerId: 'provider',
          modelId: 'model',
          usagePercent: 12,
          promptBudgetTokens: 1_000_000,
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 0,
          compactionThresholdTokens: 800_000,
          inputTokens: 24_000,
          outputTokens: 0,
          totalTokens: 24_000,
          occupiedTokens: 24_000,
          breakdown: null,
          snapshotAt: 1,
        },
        prepared: {
          requestId: 'request-1',
          turnId: 'turn-1',
          route: {
            providerId: 'provider',
            adapterId: 'openai-responses',
            selectedModelId: 'model',
            effectiveModelId: 'model',
            protocol: 'OpenAIResponses',
            catalogRevision: 'catalog-1',
            routeRevision: 'route-1',
            bindingIds: [],
          },
          wirePatch: { headers: {}, body: {} },
          controls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
          contextMode: 'normal',
          preparedInputTokens: 24_000,
          uncompactedInputTokens: 24_000,
          promptBudgetTokens: 1_000_000,
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 0,
          compactionThresholdTokens: 800_000,
          usagePercent: 2,
          breakdown: [],
          compactionApplied: false,
          filteredArtifactCount: 0,
          preparedAt: 2,
          continuation: {
            executionFingerprint: 'fp',
            strategy: 'semantic-replay',
            replayedArtifactCount: 0,
            droppedArtifactCount: 0,
            decisionCounts: [],
          },
          cache: {
            enabled: false,
            mode: 'none',
            keyCarrier: 'none',
            breakpointCarrier: 'none',
            ttl: 'none',
            breakpoint: 'none',
            stableTokenEstimate: 0,
            stableSegmentCount: 0,
            providerReported: false,
            reason: 'test',
          },
        },
        phase: 'current',
        selectedProfile: profile({
          contextWindowTokens: 1_000_000,
          contextBudgetTokens: 1_000_000,
          compactionThresholdTokens: 800_000,
        }),
        estimated: true,
      }),
    );
    expect(current).toContain('>2%<');
    expect(current).not.toContain('is-estimated');
    expect(current).not.toContain('data-estimated="true"');
  });

  it('classifies ring color across 4 semantic threshold tiers (ok, warn, high, danger)', () => {
    const renderAt = (usagePercent: number, compactionThresholdTokens = 160_000) =>
      renderToStaticMarkup(
        React.createElement(ContextUsageIndicator, {
          detailsExpanded: false,
          onDetailsExpandedChange: () => undefined,
          usage: null,
          phase: 'current',
          selectedProfile: profile({ compactionThresholdTokens }),
          prepared: {
            preparedInputTokens: 1,
            uncompactedInputTokens: 1,
            promptBudgetTokens: 200_000,
            compactionThresholdTokens,
            compactionApplied: false,
            usagePercent,
          } as PreparedTurnContextSummary,
        }),
      );

    expect(renderAt(35)).toContain('data-tier="ok"');
    expect(renderAt(50)).toContain('data-tier="warn"');
    expect(renderAt(70)).toContain('data-tier="high"');
    expect(renderAt(80)).toContain('data-tier="danger"');
    // Custom 90% threshold still marks 79% warn, 80% high, 90% danger.
    expect(renderAt(79, 180_000)).toContain('data-tier="warn"');
    expect(renderAt(82, 180_000)).toContain('data-tier="high"');
    expect(renderAt(90, 180_000)).toContain('data-tier="danger"');
  });
});
