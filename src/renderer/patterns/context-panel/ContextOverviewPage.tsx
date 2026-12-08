import { useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { useDynStyle } from '../../lib/useDynStyle';
import { useI18n } from '../../i18n';
import { Disclosure } from '../../ui/Disclosure';
import { CATEGORY_LABEL_KEYS } from './contextCategories';
import { ContextLegend } from './ContextLegend';
import { ContextRunMeterBand, ContextUsageCost } from './ContextRunMeterBand';
import { breakdownSegments, ContextSegmentBar } from './ContextSegmentBar';
import {
  awaitsExecutionContextWindow,
  resolveDisplayedCompactionThreshold,
  resolveDisplayedContextWindow,
  resolveDisplayedGeneratable,
  resolveDisplayedPromptBudget,
  type ContextUsageSelectedProfile,
} from './contextUsageDisplay';
import type { TranslationKey } from '../../i18n/messages';
import type {
  ContextCategoryId,
  ContextUsageBreakdownId,
  PreparedTurnContextSummary,
  RunContextUsageSummary,
} from '@shared/types/session';
import './ContextOverviewPage.css';
import './ContextOverviewMeter.css';

export type PreparationPhase = 'idle' | 'preparing' | 'current' | 'actual';
const METER_UNAVAILABLE = '—';

export interface ContextOverviewProps {
  prepared: PreparedTurnContextSummary | null;
  phase: PreparationPhase;
  usage: RunContextUsageSummary | null;
  selectedProfile: ContextUsageSelectedProfile | null;
  stale: boolean;
  estimated?: boolean;
  detailsExpanded: boolean;
  onDetailsExpandedChange: (expanded: boolean) => void;
}

function summaryCaptionKey(input: {
  awaitingWindow: boolean;
  showPrepared: boolean;
  showEstimated: boolean;
  showUsage: boolean;
  stale: boolean;
  phase: PreparationPhase;
}): TranslationKey {
  if (input.awaitingWindow) return 'contextBreakdown.windowPending';
  if (input.showPrepared) return 'contextBreakdown.currentRequest';
  if (input.showEstimated) return 'contextBreakdown.projected';
  if (!input.showUsage) return 'contextBreakdown.noUsageYet';
  if (input.stale) return 'contextBreakdown.staleNote';
  return input.phase === 'actual' ? 'contextBreakdown.actual' : 'contextBreakdown.lastActual';
}

/** What the overview shows, resolved once from the phase and whichever of the prepared request and the usage stands. */
function overviewModel({ prepared, phase, usage, selectedProfile, stale, estimated = false }: ContextOverviewProps) {
  const showPrepared = phase === 'current' && prepared !== null;
  const awaitingWindow = showPrepared && awaitsExecutionContextWindow(prepared);
  // A new request must not erase the last truthful snapshot before its own prepared projection arrives: preparing
  // keeps the same structure and shows the previous actual usage when there is one.
  const showUsage = !showPrepared && usage !== null;
  const showEstimated = estimated && showUsage;
  const windowTokens = resolveDisplayedPromptBudget(showPrepared, prepared, usage, selectedProfile);
  const fullWindowTokens = resolveDisplayedContextWindow(showPrepared, prepared, usage, selectedProfile);
  const compactionThresholdTokens = resolveDisplayedCompactionThreshold(showPrepared, prepared, usage, selectedProfile);
  const thresholdRatio =
    !awaitingWindow &&
    typeof compactionThresholdTokens === 'number' &&
    typeof windowTokens === 'number' &&
    windowTokens > 0
      ? Math.max(0, Math.min(100, (compactionThresholdTokens / windowTokens) * 100))
      : null;
  return {
    showPrepared,
    awaitingWindow,
    showUsage,
    showEstimated,
    windowTokens,
    compactionThresholdTokens,
    thresholdRatio,
    fullWindowTokens:
      typeof fullWindowTokens === 'number' && typeof windowTokens === 'number' && fullWindowTokens > windowTokens
        ? fullWindowTokens
        : null,
    generatableTokens:
      awaitingWindow || (!showPrepared && !showUsage)
        ? null
        : resolveDisplayedGeneratable(showPrepared, prepared, usage, selectedProfile),
    occupiedTokens: showPrepared ? prepared.preparedInputTokens : usage?.occupiedTokens,
    usagePercent:
      awaitingWindow || windowTokens === null ? null : showPrepared ? prepared.usagePercent : usage?.usagePercent,
    breakdown: awaitingWindow ? [] : showPrepared ? prepared.breakdown : (usage?.breakdown ?? []),
    hasAuthoritativeBreakdown: (showPrepared && !awaitingWindow) || (showUsage && usage.breakdown !== null),
    caption: summaryCaptionKey({ awaitingWindow, showPrepared, showEstimated, showUsage, stale, phase }),
  };
}

type OverviewModel = ReturnType<typeof overviewModel>;

const formatKnownTokens = (value: number | null | undefined, projected = false): string =>
  typeof value === 'number' ? `${projected ? '~' : ''}${formatTokenCount(value)}` : METER_UNAVAILABLE;

/** The share used, the bar of what fills the window with the compaction mark, and the note while the window is open. */
function OverviewHero({
  model,
  barEntries,
  stale,
  linkedSegment,
  onLinkedSegment,
}: {
  model: OverviewModel;
  barEntries: ReturnType<typeof breakdownSegments>;
  stale: boolean;
  linkedSegment: ContextUsageBreakdownId | null;
  onLinkedSegment: (id: ContextUsageBreakdownId | null) => void;
}) {
  const { t } = useI18n();
  const { awaitingWindow, showEstimated, occupiedTokens, windowTokens, thresholdRatio } = model;
  const thresholdStyle = useDynStyle(
    thresholdRatio == null ? {} : { '--context-threshold-left': `${thresholdRatio}%` },
  );
  const fallbackSegments =
    !awaitingWindow && typeof occupiedTokens === 'number' && occupiedTokens > 0 ? [{ tokens: occupiedTokens }] : [];
  return (
    <div className="context-breakdown-hero">
      <div
        className="context-breakdown-hero-usage"
        tabIndex={showEstimated || stale ? 0 : undefined}
        data-tooltip={
          showEstimated ? t('contextBreakdown.projectedNote') : stale ? t('contextBreakdown.staleNote') : undefined
        }
      >
        <span className="context-breakdown-pct-large">
          {typeof model.usagePercent === 'number'
            ? t('contextBreakdown.used', { percent: `${showEstimated ? '~' : ''}${model.usagePercent}%` })
            : METER_UNAVAILABLE}
        </span>
        <span className="context-breakdown-summary-caption">{t(model.caption)}</span>
        <span className="context-breakdown-hero-tokens">
          {formatKnownTokens(occupiedTokens, model.showPrepared)}
          {!awaitingWindow ? ` / ${formatKnownTokens(windowTokens)}` : null} {t('contextBreakdown.tokensLabel')}
        </span>
      </div>
      <div className="context-breakdown-scale" {...thresholdStyle}>
        <ContextSegmentBar
          segments={barEntries.length > 0 ? barEntries : fallbackSegments}
          total={windowTokens ?? 0}
          linkedId={linkedSegment}
          onLinkedId={onLinkedSegment}
        >
          {thresholdRatio != null ? (
            <span className="context-breakdown-bar-threshold" data-testid="context-breakdown-bar-threshold" />
          ) : null}
        </ContextSegmentBar>
        {thresholdRatio !== null && model.compactionThresholdTokens !== null ? (
          <span className="context-breakdown-scale-label">
            {t('contextBreakdown.budgetNote.threshold', {
              threshold: formatTokenCount(model.compactionThresholdTokens),
            })}
          </span>
        ) : null}
      </div>
      {awaitingWindow && <p className="context-breakdown-window-note">{t('contextBreakdown.windowPendingNote')}</p>}
    </div>
  );
}

/** The full window when it is larger than the prompt budget, and what this turn can still generate. */
function OverviewBudget({ model }: { model: OverviewModel }) {
  const { t } = useI18n();
  const { fullWindowTokens, generatableTokens } = model;
  if (fullWindowTokens === null && typeof generatableTokens !== 'number') return null;
  return (
    <dl className="context-breakdown-budget" data-testid="context-breakdown-window-note">
      {fullWindowTokens !== null && (
        <div>
          <dt>{t('contextBreakdown.fullWindow')}</dt>
          <dd>{formatTokenCount(fullWindowTokens)}</dd>
        </div>
      )}
      {typeof generatableTokens === 'number' && (
        <div>
          <dt>{t('contextBreakdown.turnOutput')}</dt>
          <dd>~{formatTokenCount(generatableTokens)}</dd>
        </div>
      )}
    </dl>
  );
}

/**
 * The context panel's first page: how full the window is, the bar of what fills it with the compaction mark, and every
 * category in one list. A category that held something opens its items through `onOpenCategory`; the run's token,
 * cache and cost figures wait behind a disclosure whose state the settings keep.
 */
export function ContextOverviewPage({
  onOpenCategory,
  ...props
}: ContextOverviewProps & {
  /** Opens a category's items; absent where there is no stored request to read them from. */
  onOpenCategory?: (id: ContextCategoryId, origin: string) => void;
}) {
  const { t } = useI18n();
  const [linkedSegment, setLinkedSegment] = useState<ContextUsageBreakdownId | null>(null);
  const model = overviewModel(props);
  const { usage, prepared, stale, detailsExpanded, onDetailsExpandedChange } = props;
  const barEntries = breakdownSegments(
    model.breakdown,
    (entry) => `${t(CATEGORY_LABEL_KEYS[entry.id])} · ${formatTokenCount(entry.tokens)}`,
  );
  return (
    <div className="context-breakdown-content">
      <OverviewHero
        model={model}
        barEntries={barEntries}
        stale={stale}
        linkedSegment={linkedSegment}
        onLinkedSegment={setLinkedSegment}
      />
      <OverviewBudget model={model} />
      <Disclosure
        className="context-breakdown-disclosure"
        triggerClassName="context-breakdown-details-toggle"
        bodyClassName="context-breakdown-details"
        open={detailsExpanded}
        onOpenChange={onDetailsExpandedChange}
        triggerLabel={
          detailsExpanded ? t('contextBreakdown.detailsCollapseAria') : t('contextBreakdown.detailsExpandAria')
        }
        summary={t('contextBreakdown.breakdownLabel')}
      >
        <ContextRunMeterBand
          usage={model.showUsage ? usage : null}
          preparedInput={model.showPrepared && !model.awaitingWindow ? prepared?.preparedInputTokens : undefined}
          historical={stale || model.showEstimated}
        />
        <ContextUsageCost usage={model.showUsage ? usage : null} />
        <ContextLegend
          entries={model.breakdown}
          unavailable={!model.hasAuthoritativeBreakdown}
          estimatedFreeSpace={model.showEstimated}
          linkedId={linkedSegment}
          barSegmentIds={barEntries.map((entry) => entry.id)}
          onLinkedId={setLinkedSegment}
          onOpen={onOpenCategory}
        />
      </Disclosure>
    </div>
  );
}
