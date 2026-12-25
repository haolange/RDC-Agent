import { useI18n } from '../../i18n';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { FailureAlert } from '../FailureAlert';
import { PresentationSurfaceContext } from '../presentation/presentationSurface';
import { useGenerateVisualReport } from './useGenerateVisualReport';
import { VisualReportDocument } from './VisualReportDocument';
import { useVisualReportSurface } from './visualReportSurface';
import type { VisualReportView } from '@shared/types/investigationVisualReport';

/** The reader's visual report page: the document with each component's own actions. */
export function VisualReportPage({
  sessionId,
  view,
  readerTitle,
}: {
  sessionId: string;
  view: VisualReportView;
  readerTitle: string;
}) {
  const surface = useVisualReportSurface(sessionId, 'page');
  return (
    <PresentationSurfaceContext.Provider value={{ ...surface, identity: view.contentHash }}>
      <VisualReportDocument view={view} showTitle={view.title !== readerTitle} />
    </PresentationSurfaceContext.Provider>
  );
}

/**
 * A report version with no visual report yet: what one would be, and the action that asks the current Agent for it.
 * Outside the workbench there is no Composer to ask through, and the page only says there is none.
 */
export function VisualReportEmpty({
  sessionId,
  report,
}: {
  sessionId: string;
  report: { title: string; href: string };
}) {
  const { t } = useI18n();
  const generate = useGenerateVisualReport(sessionId, report);
  return (
    <div className="visual-report-empty" data-testid="visual-report-empty">
      <EmptyState
        variant="panel"
        visual={<Icon name="artifact-visual-report" size={20} />}
        title={t('investigationReader.visual.emptyTitle')}
        description={t('investigationReader.visual.emptyBody')}
        actions={
          generate.available ? (
            <Button
              size="sm"
              loading={generate.sending}
              disabled={Boolean(generate.unavailable) || generate.sending}
              onClick={() => void generate.run()}
            >
              {t('investigationReader.card.generateVisualReport')}
            </Button>
          ) : undefined
        }
      />
      {generate.unavailable === 'planning' ? (
        <p className="visual-report-empty-note">{t('investigationReader.card.generateNeedsGeneral')}</p>
      ) : null}
      {generate.failure !== undefined ? (
        <FailureAlert reason={generate.failure} contextKey="investigationReader.card.generateFailed" />
      ) : null}
    </div>
  );
}
