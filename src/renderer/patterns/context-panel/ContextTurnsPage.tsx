import { useMemo } from 'react';
import { useI18n } from '../../i18n';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { SurfaceActionButton } from '../investigation/SurfaceActionButton';
import {
  PresentationSurfaceContext,
  type PresentationSurface,
  type SurfaceActionItem,
} from '../presentation/presentationSurface';
import { SurfaceRenderer } from '../presentation/SurfaceRenderer';
import { useContextAgentName } from './contextPanelHost';
import { usageReportSurface } from './usageReportSurface';
import { UsageTurnsBlock, type OpenRequest } from './UsageTurnsBlock';
import type { UsageReportState } from './useUsageReportData';
import type { UsageTurnsView } from '@shared/types/usageReport';

/**
 * The session's usage turn by turn: the totals, each turn opening onto its calls and the context of its last request,
 * the agents that spent the tokens, and a request to the agent to read it. It follows the ledger: each call the session
 * records reads the report again. A call that stored its request opens that request's composition.
 */
export function ContextTurnsPage({
  sessionId,
  state,
  onOpenRequest,
}: {
  sessionId: string;
  state: UsageReportState;
  onOpenRequest: OpenRequest;
}) {
  const { t, language } = useI18n();
  const agentName = useContextAgentName();
  const surface = useMemo<PresentationSurface>(
    () => ({
      sessionId,
      mode: 'live',
      renderBlock: (view: { type: string }) => {
        if (view.type !== 'usageTurns') throw new Error(`A usage report holds no ${view.type} component`);
        return <UsageTurnsBlock view={view as UsageTurnsView} onOpenRequest={onOpenRequest} />;
      },
      renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} />,
    }),
    [onOpenRequest, sessionId],
  );
  const report = state.status === 'ready' ? state.report : null;
  const view = useMemo(
    () => (report ? usageReportSurface(report, t, language, agentName) : null),
    [report, t, language, agentName],
  );
  if (state.status === 'loading')
    return (
      <span role="status" aria-label={t('usageReport.loading')}>
        <Skeleton count={4} />
      </span>
    );
  if (state.status === 'failed') return <InlineError detail={state.detail}>{t('app.error.loadFailed')}</InlineError>;
  if (!view || report?.totals.calls === 0)
    return <EmptyState variant="panel" visual={<Icon name="layers" size={20} />} title={t('usageReport.empty')} />;
  return (
    <div className="usage-report-body">
      <PresentationSurfaceContext.Provider value={surface}>
        <SurfaceRenderer view={view} />
      </PresentationSurfaceContext.Provider>
    </div>
  );
}
