import { useMemo } from 'react';
import { useWorkspace } from '../../lib/workspace';
import { useI18n } from '../../i18n';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { Button } from '../../ui/Button';
import { InlineError } from '../../ui/InlineError';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { ContextOverviewPage, type ContextOverviewProps } from './ContextOverviewPage';
import { contextReportTab } from './contextPanelHost';
import type { ContextCategoryId } from '@shared/types/session';

export interface ContextPanelProps extends ContextOverviewProps {
  open: boolean;
  onClose: () => void;
  detailsSaveError?: string;
}

export function ContextPanel({ open, onClose, detailsSaveError, ...overview }: ContextPanelProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const fallbackFocusRef = useMemo(() => liveFocusTarget('[data-testid="composer-usage-indicator"]'), []);
  function openReport(focus?: ContextCategoryId) {
    workspace?.open(contextReportTab(focus));
    onClose();
  }
  return (
    <ReadingSheet
      open={open}
      title={t('contextBreakdown.title')}
      closeLabel={t('contextBreakdown.close')}
      onClose={onClose}
      fallbackFocusRef={fallbackFocusRef}
      className="context-breakdown context-panel"
      dataTestId="context-breakdown"
      animateHeight
      actions={
        workspace ? (
          <Button size="sm" variant="ghost" data-testid="context-panel-open-report" onClick={() => openReport()}>
            {t('contextComposition.title')}
          </Button>
        ) : undefined
      }
      status={
        detailsSaveError !== undefined ? (
          <InlineError detail={detailsSaveError}>{t('contextBreakdown.detailsSaveFailed')}</InlineError>
        ) : undefined
      }
    >
      <ContextOverviewPage {...overview} onOpenCategory={workspace ? openReport : undefined} />
    </ReadingSheet>
  );
}
