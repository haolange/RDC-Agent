import { useI18n } from '../../i18n';
import { Button } from '../../ui/Button';
import { useComposerPrompt } from '../composerRequestContext';
import { FailureAlert } from '../FailureAlert';
import { useContextPanelOpener } from '../context-panel/contextPanelHost';
import { DEVELOPER_REPORT_EXPORT, FileExportStatus } from './FileExportStatus';
import { useDeveloperReportExport } from './useFileExport';
import type { SurfaceActionItem } from '../presentation/presentationSurface';
import type { ArtifactTarget } from '@shared/types/surface';

/**
 * Sends the action's prompt as the person's next message; there is no Composer to send through outside the workbench.
 * A Mission plans rather than acting on an answer's next step, so the action waits for General.
 */
function AskAction({ sessionId, label, prompt }: { sessionId: string; label: string; prompt: string }) {
  const { t } = useI18n();
  const composer = useComposerPrompt(sessionId);
  if (!composer.request) return null;
  const { missionProfile } = composer.request;
  return (
    <div className="surface-action">
      <Button
        size="sm"
        loading={composer.sending}
        disabled={composer.request.busy || missionProfile || composer.sending}
        onClick={() => void composer.send(prompt)}
      >
        {label}
      </Button>
      {missionProfile ? <p className="surface-action-note">{t('presentation.askNeedsGeneral')}</p> : null}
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

/**
 * Opens the context panel on the session's turn-by-turn usage. Where no Composer shows that session's panel, outside
 * the workbench or for another session, there is nothing to open and the action stands absent.
 */
function UsageReportAction({ sessionId, label }: { sessionId: string; label: string }) {
  const openTurns = useContextPanelOpener(sessionId);
  if (!openTurns) return null;
  return (
    <div className="surface-action">
      <Button size="sm" onClick={openTurns}>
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
