import { useState, type ReactNode, type RefObject } from 'react';
import { useI18n, type TranslationKey } from '../../i18n';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { Skeleton } from '../../ui/Skeleton';
import { CopyDiagnosticsMenu } from '../CopyDiagnostics';
import { FailureAlert } from '../FailureAlert';
import { InvestigationRecordBody } from './InvestigationRecordBody';
import { readerDiagnosticFacts, type ReaderStatus } from './readerDiagnostics';
import { useDeveloperReportExport } from './useDeveloperReportExport';
import type { InvestigationReaderRequest } from './investigationReaderContext';
import type { Translator } from '../../i18n/messages';
import type { InvestigationReadIpcResult, InvestigationReport } from '@shared/types/renderdocInvestigation';
import './InvestigationReader.css';

type ReadyResult = Required<Pick<InvestigationReadIpcResult, 'manifest' | 'record'>> & InvestigationReadIpcResult;

const isReadable = (result: InvestigationReadIpcResult | null): result is ReadyResult =>
  Boolean(result?.ok && result.manifest && result.record);

/** The status line that must stay above the scrolling body: a failed integrity check first, then a failed read. */
function statusLine(t: Translator, status: ReaderStatus, degraded: boolean, error: string | undefined): ReactNode {
  if (status === 'hash-mismatch' || status === 'degraded' || degraded)
    return (
      <InlineError data-testid="investigation-reader-integrity" detail={error}>
        {t(
          status === 'hash-mismatch'
            ? 'investigationReader.integrity.hashMismatch'
            : 'investigationReader.integrity.degraded',
        )}
      </InlineError>
    );
  if (status === 'error') return <InlineError detail={error}>{t('app.error.loadFailed')}</InlineError>;
  return undefined;
}

/** The technical report export's progress and outcome, kept above the body with the record's own status. */
function ExportStatus({ exporter }: { exporter: ReturnType<typeof useDeveloperReportExport> }) {
  const { t } = useI18n();
  if (exporter.failure !== undefined)
    return <FailureAlert reason={exporter.failure} contextKey="investigationReader.exportFailed" />;
  if (exporter.busy)
    return (
      <p className="investigation-reader-notice" role="status">
        {t('investigationReader.exportPreparing')}
      </p>
    );
  const path = exporter.exportedPath;
  if (!path) return null;
  return (
    <p className="investigation-reader-notice" role="status">
      <span>{t('investigationReader.exported', { file: path.split(/[\\/]/).pop() ?? path })}</span>
      <Button variant="ghost" size="sm" onClick={() => exporter.reveal(path)}>
        {t('investigationReader.revealExport')}
      </Button>
    </p>
  );
}

/**
 * One investigation record in the reading sheet: its title, version state and content, a failed integrity check stated
 * loudly above the body, and the header's expand toggle, technical report export (reports only) and copy-diagnostics
 * action. Escape leaves the expanded size before it closes the sheet.
 */
export function InvestigationReaderSheet({
  open,
  request,
  onClose,
  onExited,
  fallbackFocusRef,
}: {
  open: boolean;
  request: InvestigationReaderRequest;
  onClose: () => void;
  onExited: () => void;
  fallbackFocusRef?: RefObject<HTMLElement>;
}) {
  const { t } = useI18n();
  const api = useElectronApi();
  const [expanded, setExpanded] = useState(false);
  const { sessionId, artifactId, contentHash, known = {} } = request;
  const read = useAsyncValue(JSON.stringify([sessionId, artifactId, contentHash]), () =>
    readInvestigationArtifact(api, { sessionId, artifactId, expectedHash: contentHash }),
  );
  const result: InvestigationReadIpcResult | null =
    read.status === 'ready'
      ? read.value
      : read.status === 'error'
        ? { ok: false, status: 'error', error: errorDetail(read.error) }
        : null;
  const status: ReaderStatus = result ? result.status : 'loading';
  const manifest = result?.manifest;
  const kind = manifest?.kind ?? known.kind;
  const title =
    manifest?.title ||
    known.title ||
    t(kind ? (`control.rightRail.artifacts.kind.${kind}` as TranslationKey) : 'investigationReader.title');
  const versionStatus = manifest?.status ?? known.status;
  const report =
    isReadable(result) && result.manifest.kind === 'report' ? (result.record as InvestigationReport) : null;
  const exporter = useDeveloperReportExport(
    report ? { sessionId, artifactId, expectedHash: result?.contentHash || contentHash } : null,
  );
  const recordStatus = statusLine(t, status, Boolean(known.degraded), result?.error);
  const exportStatus = <ExportStatus exporter={exporter} />;
  const facts = readerDiagnosticFacts(
    {
      artifactId,
      contentHash: result?.contentHash || contentHash,
      createdAt: known.createdAt,
      manifest,
      status,
      report,
    },
    t,
  );

  return (
    <ReadingSheet
      open={open}
      title={title}
      meta={kind ? t(`control.rightRail.artifacts.kind.${kind}` as TranslationKey) : undefined}
      closeLabel={t('investigationReader.close')}
      onClose={onClose}
      onExited={onExited}
      size={expanded ? 'expanded' : 'reading'}
      onEscape={expanded ? () => setExpanded(false) : onClose}
      fallbackFocusRef={fallbackFocusRef}
      dataTestId="investigation-reader"
      className="investigation-reader"
      actions={
        <>
          {exporter.available ? (
            <IconButton
              size="sm"
              label={t('investigationReader.exportDeveloperReport')}
              data-tooltip={t('investigationReader.exportDeveloperReport')}
              disabled={exporter.busy}
              aria-busy={exporter.busy}
              onClick={() => void exporter.run()}
            >
              <Icon name="download" size={14} />
            </IconButton>
          ) : null}
          <IconButton
            size="sm"
            label={t(expanded ? 'investigationReader.collapse' : 'investigationReader.expand')}
            data-tooltip={t(expanded ? 'investigationReader.collapse' : 'investigationReader.expand')}
            aria-pressed={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <Icon name={expanded ? 'collapse' : 'expand'} size={14} />
          </IconButton>
          <CopyDiagnosticsMenu facts={facts} testId="investigation-reader-diagnostics" />
        </>
      }
      status={
        recordStatus || exporter.busy || exporter.exportedPath || exporter.failure !== undefined ? (
          <>
            {recordStatus}
            {exportStatus}
          </>
        ) : undefined
      }
    >
      <div className="investigation-reader-body">
        {versionStatus && (
          <div className="investigation-reader-status">
            <Badge variant="outline">
              {t(`control.rightRail.artifacts.status.${versionStatus}` as TranslationKey)}
            </Badge>
          </div>
        )}
        {status === 'loading' ? (
          <span role="status" aria-label={t('investigationReader.loading')}>
            <Skeleton count={4} />
          </span>
        ) : null}
        {isReadable(result) ? <InvestigationRecordBody sessionId={sessionId} result={result} /> : null}
      </div>
    </ReadingSheet>
  );
}
