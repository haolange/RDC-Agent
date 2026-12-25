import { createPortal } from 'react-dom';
import React, { useContext, useCallback, useState } from 'react';
import { ReadingInTab, useWorkspace, WorkspacePane } from '../../lib/workspace';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useI18n } from '../../i18n';
import { useProjectStore } from '../../stores/projectStore';
import { PlainButton } from '../../ui/PlainButton';
import { useRegisterContextPanel } from './contextPanelHost';
import { ContextPanel } from './ContextPanel';
import {
  awaitsExecutionContextWindow,
  resolveDisplayedCompactionThreshold,
  resolveDisplayedPromptBudget,
  type ContextUsageSelectedProfile,
} from './contextUsageDisplay';
import type { PreparationPhase } from './ContextOverviewPage';
import type { PreparedTurnContextSummary, RunContextUsageSummary } from '@shared/types/session';

const METER_UNAVAILABLE = '—';

export type ContextUsageRingTier = 'ok' | 'warn' | 'high' | 'danger';

export function resolveUsageRingTier(percent: number, thresholdPercent = 80): ContextUsageRingTier {
  if (percent >= thresholdPercent || percent >= 90) return 'danger';
  if (percent >= Math.max(50, thresholdPercent - 10)) return 'high';
  if (percent >= 50) return 'warn';
  return 'ok';
}

function resolveIndicatorMetrics(input: {
  phase: PreparationPhase;
  usage: RunContextUsageSummary | null;
  prepared: PreparedTurnContextSummary | null;
  selectedProfile: ContextUsageSelectedProfile | null;
  estimated: boolean;
}) {
  const { phase, usage, prepared, selectedProfile, estimated } = input;
  const showPrepared = phase === 'current' && prepared !== null;
  const awaitingWindow = showPrepared && awaitsExecutionContextWindow(prepared);
  const previewActive = estimated && !showPrepared && usage !== null;
  const showEstimatedRing = previewActive && phase !== 'preparing';
  const usagePercent = showPrepared ? prepared.usagePercent : (usage?.usagePercent ?? 0);
  const normalizedPercent = awaitingWindow ? 0 : Math.max(0, Math.min(100, usagePercent));
  const budgetTokens = resolveDisplayedPromptBudget(showPrepared, prepared, usage, selectedProfile);
  const thresholdTokens = resolveDisplayedCompactionThreshold(showPrepared, prepared, usage, selectedProfile);
  const thresholdPercent =
    typeof budgetTokens === 'number' && budgetTokens > 0 && typeof thresholdTokens === 'number'
      ? Math.max(50, Math.min(95, (thresholdTokens / budgetTokens) * 100))
      : 80;
  const ringTier =
    !awaitingWindow && phase !== 'preparing' && (usage || showPrepared)
      ? resolveUsageRingTier(normalizedPercent, thresholdPercent)
      : undefined;
  return {
    showPrepared,
    awaitingWindow,
    previewActive,
    showEstimatedRing,
    normalizedPercent,
    ringTier,
    percentLabel: showEstimatedRing ? `~${normalizedPercent}%` : `${normalizedPercent}%`,
  };
}

export interface ContextUsageMenuController {
  open: boolean;
  show: () => void;
  toggle: () => void;
  close: () => void;
}

export const ContextUsageIndicator: React.FC<{
  usage: RunContextUsageSummary | null;
  prepared: PreparedTurnContextSummary | null;
  phase: PreparationPhase;
  selectedProfile: ContextUsageSelectedProfile | null;
  stale?: boolean;
  estimated?: boolean;
  menu?: ContextUsageMenuController;
  detailsExpanded: boolean;
  detailsSaveError?: string;
  onDetailsExpandedChange: (expanded: boolean) => void;
}> = ({
  usage,
  prepared,
  phase,
  selectedProfile,
  stale = false,
  estimated = false,
  menu,
  detailsExpanded,
  detailsSaveError,
  onDetailsExpandedChange,
}) => {
  const { t } = useI18n();
  const [localOpen, setLocalOpen] = useState(false);
  const open = menu?.open ?? localOpen;
  const { showPrepared, awaitingWindow, previewActive, showEstimatedRing, normalizedPercent, ringTier, percentLabel } =
    resolveIndicatorMetrics({ phase, usage, prepared, selectedProfile, estimated });
  const radius = 16.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - normalizedPercent / 100);

  const closePopover = useCallback(() => {
    if (menu) {
      menu.close();
      return;
    }
    setLocalOpen(false);
  }, [menu]);
  const sessionId = useProjectStore((state) => state.currentSessionId);
  const workspace = useWorkspace();
  const pane = useContext(WorkspacePane);
  const contextTab = useWorkspaceStore((s) =>
    s.current?.value.active === 'context' ? s.current.value.tabs.find((t) => t.kind === 'context') : undefined,
  );
  // An answer's "turn by turn" action opens this panel straight on that page.
  const [turnsRequest, setTurnsRequest] = useState(0);
  const openTurns = useCallback(() => {
    setTurnsRequest((current) => current + 1);
    if (menu) menu.show();
    else setLocalOpen(true);
  }, [menu]);
  useRegisterContextPanel(sessionId, openTurns);
  const togglePopover = useCallback(() => {
    if (menu) {
      menu.toggle();
      return;
    }
    setLocalOpen((current) => !current);
  }, [menu]);

  const ariaLabel =
    phase === 'preparing'
      ? t('contextBreakdown.preparing')
      : awaitingWindow
        ? t('contextBreakdown.windowPendingAria')
        : showPrepared
          ? t('contextBreakdown.currentRequestAria', { percent: normalizedPercent })
          : previewActive
            ? t('contextBreakdown.projectedAria', { percent: normalizedPercent })
            : usage
              ? phase === 'actual'
                ? t('contextBreakdown.actualAria', { percent: normalizedPercent })
                : t('contextBreakdown.lastActualAria', { percent: normalizedPercent })
              : t('contextBreakdown.noUsageYet');
  const valueText =
    phase === 'preparing' || awaitingWindow ? '…' : usage || showPrepared ? percentLabel : METER_UNAVAILABLE;

  return (
    <div className="composer-usage">
      <PlainButton
        className={`composer-usage-indicator${stale && !showPrepared ? ' is-stale' : ''}${phase === 'preparing' || awaitingWindow ? ' is-pending' : ''}${showEstimatedRing ? ' is-estimated' : ''}`}
        data-testid="composer-usage-indicator"
        data-tier={ringTier}
        data-estimated={showEstimatedRing ? 'true' : undefined}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-tooltip={ariaLabel}
        onClick={togglePopover}
      >
        <svg className="composer-usage-ring" viewBox="0 0 36 36" aria-hidden="true">
          <circle className="composer-usage-ring-track" cx="18" cy="18" r={radius} />
          <circle
            className="composer-usage-ring-progress"
            cx="18"
            cy="18"
            r={radius}
            strokeDasharray={normalizedPercent >= 100 ? undefined : `${circumference} ${circumference}`}
            strokeDashoffset={normalizedPercent >= 100 ? undefined : dashOffset}
            visibility={normalizedPercent <= 0 || phase === 'preparing' || awaitingWindow ? 'hidden' : undefined}
          />
        </svg>
        <span className="composer-usage-value">
          <span className="composer-usage-value-number">{valueText}</span>
        </span>
      </PlainButton>
      {workspace && pane && contextTab
        ? createPortal(
            <ReadingInTab.Provider value>
              <ContextPanel
                key={workspace.sessionId}
                open
                sessionId={workspace.sessionId}
                turnsRequest={0}
                initialPages={contextTab.pages}
                prepared={showPrepared ? prepared : null}
                phase={phase}
                usage={usage}
                selectedProfile={selectedProfile}
                stale={stale}
                estimated={previewActive}
                detailsExpanded={detailsExpanded}
                detailsSaveError={detailsSaveError}
                onDetailsExpandedChange={onDetailsExpandedChange}
                onClose={workspace.close}
              />
            </ReadingInTab.Provider>,
            pane,
          )
        : null}
      <ContextPanel
        open={open}
        sessionId={sessionId}
        turnsRequest={turnsRequest}
        prepared={showPrepared ? prepared : null}
        phase={phase}
        usage={usage}
        selectedProfile={selectedProfile}
        stale={stale}
        estimated={previewActive}
        detailsExpanded={detailsExpanded}
        detailsSaveError={detailsSaveError}
        onDetailsExpandedChange={onDetailsExpandedChange}
        onClose={closePopover}
      />
    </div>
  );
};
