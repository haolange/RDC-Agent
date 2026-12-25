import { useContext, useState, type ReactNode, type RefObject } from 'react';
import {
  investigationRecordLink,
  type InvestigationReadIpcResult,
  type InvestigationReport,
} from '@shared/types/renderdocInvestigation';
import { ReadingInTab, useWorkspace } from '../../lib/workspace';
import { useI18n, type TranslationKey } from '../../i18n';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { useWorkflowStore } from '../../stores/workflowStore';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { Skeleton } from '../../ui/Skeleton';
import { Tabs } from '../../ui/Tabs';
import { CopyDiagnosticsMenu } from '../CopyDiagnostics';
import {
  DEVELOPER_REPORT_EXPORT,
  FileExportStatus,
  VISUAL_REPORT_PDF_EXPORT,
  exportHasStatus,
} from './FileExportStatus';
import { InvestigationRecordBody } from './InvestigationRecordBody';
import { readerDiagnosticFacts, type ReaderStatus } from './readerDiagnostics';
import { useDeveloperReportExport, useFileExport, type FileExport } from './useFileExport';
import { useVisualReportPrint } from './visualReportPrintContext';
import { VisualReportEmpty, VisualReportPage } from './VisualReportPage';
import { reportVersionKey, visualReportRevision } from './visualReportRevision';
import type { InvestigationReaderRequest } from './investigationReaderContext';
import type { Translator } from '../../i18n/messages';
import type { VisualReportView } from '@shared/types/investigationVisualReport';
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

type ReaderPage = 'review' | 'visual';

/** A report's two pages: the review of its claims and evidence, and its visual report or the way to ask for one. */
function ReportPages({
  sessionId,
  result,
  readerTitle,
  page,
  onPage,
}: {
  sessionId: string;
  result: ReadyResult;
  readerTitle: string;
  page: ReaderPage;
  onPage: (page: ReaderPage) => void;
}) {
  const { t } = useI18n();
  const { manifest, visualReport } = result;
  const href = investigationRecordLink(manifest.contentRef, result.contentHash || manifest.contentHash);
  return (
    <Tabs
      className="investigation-reader-pages"
      label={t('investigationReader.pages')}
      tabs={[
        { id: 'review', label: t('investigationReader.page.review') },
        { id: 'visual', label: t('investigationReader.page.visual') },
      ]}
      value={page}
      onChange={(id) => onPage(id === 'visual' ? 'visual' : 'review')}
    >
      {page === 'review' ? (
        <InvestigationRecordBody sessionId={sessionId} result={result} readerTitle={readerTitle} />
      ) : visualReport ? (
        <VisualReportPage sessionId={sessionId} view={visualReport} readerTitle={readerTitle} />
      ) : (
        <VisualReportEmpty sessionId={sessionId} report={{ title: manifest.title, href }} />
      )}
    </Tabs>
  );
}

/** The PDF export of the visual report on screen, where the window can print. */
function useVisualReportPdf(sessionId: string, view: VisualReportView | undefined) {
  const print = useVisualReportPrint();
  return useFileExport(
    view ? [sessionId, view.artifactId, view.contentHash].join('|') : null,
    print && view ? () => print(sessionId, view) : null,
  );
}

/** The record as main read it, and what the opener knew while it loads. */
function useReaderRecord({ sessionId, artifactId, contentHash, known = {} }: InvestigationReaderRequest) {
  const api = useElectronApi();
  const version = reportVersionKey(artifactId, contentHash);
  const revision = useWorkflowStore((state) => visualReportRevision(state, sessionId, version));
  const read = useAsyncValue(JSON.stringify([sessionId, version, revision]), () =>
    readInvestigationArtifact(api, { sessionId, artifactId, expectedHash: contentHash }),
  );
  // The sheet is keyed by record. A newer visual can refresh that record in the open page without an empty flash.
  const [shown, setShown] = useState<InvestigationReadIpcResult | null>(null);
  if (read.status === 'ready' && read.value !== shown) setShown(read.value);
  const result: InvestigationReadIpcResult | null =
    read.status === 'ready'
      ? read.value
      : read.status === 'error'
        ? { ok: false, status: 'error', error: errorDetail(read.error) }
        : shown;
  const status: ReaderStatus = result ? result.status : 'loading';
  return { result, status, manifest: result?.manifest, kind: result?.manifest?.kind ?? known.kind };
}

/** One export as a header icon button; nothing while the record offers no such export. */
function ExportAction({
  exporter,
  label,
  icon,
}: {
  exporter: FileExport;
  label: string;
  icon: 'printer' | 'download';
}) {
  if (!exporter.available) return null;
  return (
    <IconButton
      size="sm"
      label={label}
      data-tooltip={label}
      disabled={exporter.busy}
      aria-busy={exporter.busy}
      onClick={() => void exporter.run()}
    >
      <Icon name={icon} size={14} />
    </IconButton>
  );
}

/**
 * One investigation record in the reading sheet: its title, version state and content, a failed integrity check stated
 * loudly above the body, and the header's expand toggle, exports and copy-diagnostics action. A report reads on two
 * pages, its review and its visual report; the visual report on screen exports as a PDF, a report as a technical
 * report zip. Escape leaves the expanded size before it closes the sheet.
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
  const [expanded, setExpanded] = useState(false);
  const { sessionId, artifactId, contentHash, known = {} } = request;
  // The host remounts the sheet for each record and page asked for, so the opener's page is only the first one.
  const [localPage, setPage] = useState<ReaderPage>(request.page ?? 'review');
  const tab = useContext(ReadingInTab);
  const workspace = useWorkspace();
  const page = tab ? (request.page ?? 'review') : localPage;
  const { result, status, manifest, kind } = useReaderRecord(request);
  const kindLabel = kind ? t(`control.rightRail.artifacts.kind.${kind}` as TranslationKey) : undefined;
  const title = manifest?.title || known.title || kindLabel || t('investigationReader.title');
  const versionStatus = manifest?.status ?? known.status;
  // A ready record says nothing by its status; any other status stands beside the kind on the title's second line.
  const statusLabel =
    versionStatus && versionStatus !== 'ready'
      ? t(`control.rightRail.artifacts.status.${versionStatus}` as TranslationKey)
      : undefined;
  const report =
    isReadable(result) && result.manifest.kind === 'report' ? (result.record as InvestigationReport) : null;
  const exporter = useDeveloperReportExport(
    report ? { sessionId, artifactId, expectedHash: result?.contentHash || contentHash } : null,
  );
  const shownVisual = kind === 'visual_report' || (report && page === 'visual') ? result?.visualReport : undefined;
  const pdf = useVisualReportPdf(sessionId, shownVisual);
  const recordStatus = statusLine(t, status, Boolean(known.degraded), result?.error);
  const exportStatus = exportHasStatus(exporter) || exportHasStatus(pdf);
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
      meta={[kindLabel, statusLabel].filter(Boolean).join(' · ') || undefined}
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
          <ExportAction exporter={pdf} label={t('investigationReader.visual.exportPdf')} icon="printer" />
          <ExportAction exporter={exporter} label={t('investigationReader.exportDeveloperReport')} icon="download" />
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
        recordStatus || exportStatus ? (
          <>
            {recordStatus}
            <FileExportStatus exporter={exporter} messages={DEVELOPER_REPORT_EXPORT} />
            <FileExportStatus exporter={pdf} messages={VISUAL_REPORT_PDF_EXPORT} />
          </>
        ) : undefined
      }
    >
      <div className="investigation-reader-body">
        {status === 'loading' ? (
          <span role="status" aria-label={t('investigationReader.loading')}>
            <Skeleton count={4} />
          </span>
        ) : null}
        {isReadable(result) && report ? (
          <ReportPages
            sessionId={sessionId}
            result={result}
            readerTitle={title}
            page={page}
            onPage={(next) => {
              if (tab) workspace?.update({ kind: 'record', artifactId, contentHash, page: next, title });
              else setPage(next);
            }}
          />
        ) : isReadable(result) ? (
          <InvestigationRecordBody sessionId={sessionId} result={result} readerTitle={title} />
        ) : null}
      </div>
    </ReadingSheet>
  );
}
