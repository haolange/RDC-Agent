import { useI18n, type TranslationKey } from '../../i18n';
import { Button } from '../../ui/Button';
import { FailureAlert } from '../FailureAlert';
import type { FileExport } from './useFileExport';
import './InvestigationReader.css';

/** The words of one kind of export: while it prepares, once a file is saved (`{file}`), and when it failed. */
export interface FileExportMessages {
  preparing: TranslationKey;
  exported: TranslationKey;
  failed: TranslationKey;
}

/** Whether the export has anything to say: it is preparing, saved a file or failed. */
export const exportHasStatus = (exporter: FileExport) =>
  exporter.busy || Boolean(exporter.exportedPath) || exporter.failure !== undefined;

/** An export's progress and outcome, beside the control that started it. */
export function FileExportStatus({ exporter, messages }: { exporter: FileExport; messages: FileExportMessages }) {
  const { t } = useI18n();
  if (exporter.failure !== undefined) return <FailureAlert reason={exporter.failure} contextKey={messages.failed} />;
  if (exporter.busy)
    return (
      <div className="investigation-reader-notice" role="status">
        {t(messages.preparing)}
      </div>
    );
  const path = exporter.exportedPath;
  if (!path) return null;
  return (
    <div className="investigation-reader-notice" role="status">
      <span>{t(messages.exported, { file: path.split(/[\\/]/).pop() ?? path })}</span>
      <Button variant="ghost" size="sm" onClick={() => exporter.reveal(path)}>
        {t('investigationReader.revealExport')}
      </Button>
    </div>
  );
}

export const DEVELOPER_REPORT_EXPORT: FileExportMessages = {
  preparing: 'investigationReader.exportPreparing',
  exported: 'investigationReader.exported',
  failed: 'investigationReader.exportFailed',
};

export const VISUAL_REPORT_PDF_EXPORT: FileExportMessages = {
  preparing: 'investigationReader.visual.pdfPreparing',
  exported: 'investigationReader.visual.pdfExported',
  failed: 'investigationReader.visual.pdfFailed',
};
