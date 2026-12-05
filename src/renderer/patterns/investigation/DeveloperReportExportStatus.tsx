import { useI18n } from '../../i18n';
import { Button } from '../../ui/Button';
import { FailureAlert } from '../FailureAlert';
import type { useDeveloperReportExport } from './useDeveloperReportExport';
import './InvestigationReader.css';

type Exporter = ReturnType<typeof useDeveloperReportExport>;

/** Whether the export has anything to say: it is preparing, saved a file or failed. */
export const exportHasStatus = (exporter: Exporter) =>
  exporter.busy || Boolean(exporter.exportedPath) || exporter.failure !== undefined;

/** The technical report export's progress and outcome, beside the control that started it. */
export function DeveloperReportExportStatus({ exporter }: { exporter: Exporter }) {
  const { t } = useI18n();
  if (exporter.failure !== undefined)
    return <FailureAlert reason={exporter.failure} contextKey="investigationReader.exportFailed" />;
  if (exporter.busy)
    return (
      <div className="investigation-reader-notice" role="status">
        {t('investigationReader.exportPreparing')}
      </div>
    );
  const path = exporter.exportedPath;
  if (!path) return null;
  return (
    <div className="investigation-reader-notice" role="status">
      <span>{t('investigationReader.exported', { file: path.split(/[\\/]/).pop() ?? path })}</span>
      <Button variant="ghost" size="sm" onClick={() => exporter.reveal(path)}>
        {t('investigationReader.revealExport')}
      </Button>
    </div>
  );
}
