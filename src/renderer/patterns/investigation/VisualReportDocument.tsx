import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { Badge } from '../../ui/Badge';
import { Icon } from '../../ui/Icon';
import { PresentationBlock } from '../presentation/PresentationBlock';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
import type { PresentationSlot } from '@shared/types/presentationBlocks';
import './visual-report.css';

/** The lead: headline numbers side by side, a comparison or chart across the full width. */
export function VisualReportLead({ slots }: { slots: readonly PresentationSlot[] }) {
  return (
    <div className="visual-report-lead">
      {slots.map((slot) => (
        <div key={slot.path} className={cn('visual-report-lead-item', slot.view.type !== 'metric' && 'is-wide')}>
          <PresentationBlock slot={slot} />
        </div>
      ))}
    </div>
  );
}

/**
 * A visual report as one document: its title and Mission, a note when the report it lays out has a newer version,
 * the lead, then each section. The reading page and the print surface draw the same document.
 */
export function VisualReportDocument({ view }: { view: VisualReportView }) {
  const { t } = useI18n();
  return (
    <article className="visual-report" aria-label={view.title} data-testid="visual-report">
      <header className="visual-report-header">
        <h2 className="visual-report-title">{view.title}</h2>
        <Badge variant="outline">{t(`control.rightRail.artifacts.mission.${view.mission}`)}</Badge>
      </header>
      {view.reportCurrent ? null : (
        <p className="visual-report-notice" role="note">
          <Icon name="info" size={14} />
          {t('investigationReader.visual.superseded')}
        </p>
      )}
      <VisualReportLead slots={view.lead} />
      {view.sections.map((section, index) => (
        <section key={`${index}:${section.heading}`} className="visual-report-section">
          <h3 className="visual-report-heading">{section.heading}</h3>
          {section.blocks.map((slot) => (
            <PresentationBlock key={slot.path} slot={slot} />
          ))}
        </section>
      ))}
    </article>
  );
}
