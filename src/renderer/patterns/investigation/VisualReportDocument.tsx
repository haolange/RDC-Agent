import { useI18n } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { Icon } from '../../ui/Icon';
import { SurfaceRenderer } from '../presentation/SurfaceRenderer';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
import './visual-report.css';

/**
 * A visual report as one document: its title and Mission, a note when the report it lays out has a newer version,
 * then the component tree the Agent composed. The reading page and the print surface draw the same document.
 */
export function VisualReportDocument({ view, showTitle = true }: { view: VisualReportView; showTitle?: boolean }) {
  const { t } = useI18n();
  return (
    <article className="visual-report" aria-label={view.title} data-testid="visual-report">
      <header className="visual-report-header">
        {showTitle ? <h2 className="visual-report-title">{view.title}</h2> : null}
        <Badge variant="outline">{t(`control.rightRail.artifacts.mission.${view.mission}`)}</Badge>
      </header>
      {view.reportCurrent ? null : (
        <p className="visual-report-notice" role="note">
          <Icon name="info" size={14} />
          {t('investigationReader.visual.superseded')}
        </p>
      )}
      <SurfaceRenderer view={view.surface} />
    </article>
  );
}
