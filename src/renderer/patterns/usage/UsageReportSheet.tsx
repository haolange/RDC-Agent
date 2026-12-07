import { useMemo, useState, type RefObject } from 'react';
import { useI18n } from '../../i18n';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { Skeleton } from '../../ui/Skeleton';
import { SurfaceActionButton } from '../investigation/SurfaceActionButton';
import {
  PresentationSurfaceContext,
  type PresentationSurface,
  type SurfaceActionItem,
} from '../presentation/presentationSurface';
import { SurfaceRenderer } from '../presentation/SurfaceRenderer';
import { usageReportSurface } from './usageReportSurface';
import { UsageTurnsBlock } from './UsageTurnsBlock';
import { useUsageReportData } from './useUsageReportData';
import type { UsageTurnsView } from '@shared/types/usageReport';

function renderUsageBlock(view: { type: string }) {
  if (view.type !== 'usageTurns') throw new Error(`A usage report holds no ${view.type} component`);
  return <UsageTurnsBlock view={view as UsageTurnsView} />;
}

/** The report's body: its surface once read, and while it reads, fails or holds no calls, a plain state in its place. */
function UsageReportBody({ sessionId }: { sessionId: string }) {
  const { t, language } = useI18n();
  const state = useUsageReportData(sessionId);
  const surface = useMemo<PresentationSurface>(
    () => ({
      sessionId,
      mode: 'live',
      renderBlock: renderUsageBlock,
      renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} />,
    }),
    [sessionId],
  );
  const report = state.status === 'ready' ? state.report : null;
  const view = useMemo(() => (report ? usageReportSurface(report, t, language) : null), [report, t, language]);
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
    <PresentationSurfaceContext.Provider value={surface}>
      <SurfaceRenderer view={view} />
    </PresentationSurfaceContext.Provider>
  );
}

/**
 * The session's usage turn by turn, in the reading sheet over the transcript: the totals, each turn opening onto its
 * calls and the context of its last request, the agents that spent the tokens, and a request to the agent to read it.
 * It follows the ledger: each new call the session records reads the report again. Escape leaves the expanded size
 * before it closes the sheet.
 */
export function UsageReportSheet({
  open,
  sessionId,
  onClose,
  onExited,
  fallbackFocusRef,
}: {
  open: boolean;
  sessionId: string;
  onClose: () => void;
  onExited: () => void;
  fallbackFocusRef?: RefObject<HTMLElement>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const toggleLabel = t(expanded ? 'investigationReader.collapse' : 'investigationReader.expand');
  return (
    <ReadingSheet
      open={open}
      title={t('usageReport.title')}
      closeLabel={t('usageReport.close')}
      onClose={onClose}
      onExited={onExited}
      size={expanded ? 'expanded' : 'reading'}
      onEscape={expanded ? () => setExpanded(false) : onClose}
      fallbackFocusRef={fallbackFocusRef}
      dataTestId="usage-report"
      className="usage-report"
      actions={
        <IconButton
          size="sm"
          label={toggleLabel}
          data-tooltip={toggleLabel}
          aria-pressed={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <Icon name={expanded ? 'collapse' : 'expand'} size={14} />
        </IconButton>
      }
    >
      <div className="usage-report-body">
        <UsageReportBody sessionId={sessionId} />
      </div>
    </ReadingSheet>
  );
}
