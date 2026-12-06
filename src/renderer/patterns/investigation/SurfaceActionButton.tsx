import { Button } from '../../ui/Button';
import { useComposerPrompt } from '../composerRequestContext';
import { FailureAlert } from '../FailureAlert';
import { useUsageReport } from '../usage/usageReportContext';
import { DEVELOPER_REPORT_EXPORT, FileExportStatus } from './FileExportStatus';
import { useDeveloperReportExport } from './useFileExport';
import type { SurfaceActionItem } from '../presentation/presentationSurface';
import type { ArtifactTarget } from '@shared/types/surface';

/** Sends the action's prompt as the person's next message; there is no Composer to send through outside the workbench. */
function AskAction({ sessionId, label, prompt }: { sessionId: string; label: string; prompt: string }) {
  const composer = useComposerPrompt(sessionId);
  if (!composer.request) return null;
  return (
    <div className="surface-action">
      <Button
        size="sm"
        loading={composer.sending}
        disabled={composer.request.busy || composer.sending}
        onClick={() => void composer.send(prompt)}
      >
        {label}
      </Button>
      {composer.failure !== undefined ? (
        <FailureAlert reason={composer.failure} contextKey="presentation.askFailed" />
      ) : null}
    </div>
  );
}

function ExportAction({ sessionId, label, report }: { sessionId: string; label: string; report: ArtifactTarget }) {
  const exporter = useDeveloperReportExport({ sessionId, ...report });
  if (!exporter.available) return null;
  return (
    <div className="surface-action">
      <Button size="sm" loading={exporter.busy} disabled={exporter.busy} onClick={() => void exporter.run()}>
        {label}
      </Button>
      <FileExportStatus exporter={exporter} messages={DEVELOPER_REPORT_EXPORT} />
    </div>
  );
}

/** Opens the session's usage report; outside the workbench there is no report to open and the action stands absent. */
function UsageReportAction({ sessionId, label }: { sessionId: string; label: string }) {
  const openUsageReport = useUsageReport();
  if (!openUsageReport) return null;
  return (
    <div className="surface-action">
      <Button size="sm" onClick={() => openUsageReport(sessionId)}>
        {label}
      </Button>
    </div>
  );
}

/** One action of an investigation's surface, as a button that runs it with its progress and outcome beside it. */
export function SurfaceActionButton({ sessionId, item }: { sessionId: string; item: SurfaceActionItem }) {
  const { action } = item;
  if (action.type === 'ask') return <AskAction sessionId={sessionId} label={item.label} prompt={action.prompt} />;
  if (action.type === 'openUsageReport') return <UsageReportAction sessionId={sessionId} label={item.label} />;
  return <ExportAction sessionId={sessionId} label={item.label} report={action.report} />;
}
