import React, { type RefObject } from 'react';
import {
  bareInvestigationHash,
  type InvestigationReadIpcResult,
  type InvestigationReport,
} from '@shared/types/renderdocInvestigation';
import { TaskDialog } from '../../ui/TaskDialog';
import { Badge } from '../../ui/Badge';
import { Skeleton } from '../../ui/Skeleton';
import { useI18n, type TranslationKey } from '../../i18n';
import { InlineError } from '../../ui/InlineError';
import { CopyDiagnosticsMenu, type DiagnosticFact } from '../CopyDiagnostics';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readInvestigationArtifact } from '../../services/investigationArtifacts';
import { useElectronApi } from '../../hooks/useElectronApi';
import { InvestigationReportView } from './InvestigationReportView';
import { reportDiagnosticFacts } from './investigationReportModel';
import type { InvestigationArtifactRow } from '@shared/types/trace';
import type { Translator } from '../../i18n/messages';
import './InvestigationPreview.css';

type PreviewStatus = 'empty' | 'loading' | 'ready' | 'degraded' | 'error' | 'hash-mismatch';

/** The sentence a non-report record is about: its statement or summary, whichever it carries. */
const recordText = (record: unknown): string => {
  if (!record || typeof record !== 'object') return '';
  const fields = record as Record<string, unknown>;
  const text = [fields.statement, fields.summary].find((value) => typeof value === 'string' && value.trim());
  return typeof text === 'string' ? text.trim() : '';
};

/** Everything the preview keeps off screen, for its one copy-diagnostics action: the record, then the report it holds. */
function previewDiagnosticFacts(
  {
    row,
    manifest,
    status,
    bareHash,
    report,
  }: {
    row: Pick<InvestigationArtifactRow, 'artifactId'> & Partial<Pick<InvestigationArtifactRow, 'createdAt'>>;
    manifest: InvestigationReadIpcResult['manifest'];
    status: PreviewStatus;
    bareHash: string;
    report: InvestigationReport | null;
  },
  t: Translator,
): DiagnosticFact[] {
  return [
    { label: 'ID', value: row.artifactId },
    { label: t('control.rightRail.artifacts.preview.hash'), value: bareHash ? `sha256:${bareHash}` : null },
    { label: t('control.rightRail.artifacts.preview.version'), value: manifest?.createdAt ?? row.createdAt },
    { label: t('control.rightRail.artifacts.preview.stateLabel'), value: status },
    { label: t('control.rightRail.artifacts.preview.supersedes'), value: manifest?.supersedes },
    ...(report ? reportDiagnosticFacts(report, t) : []),
  ];
}

/**
 * An investigation record opens on its content: the report, or the record's own statement. A record that failed its
 * integrity check says so first and loudly. The id, hash, version time, load state, superseded record and the
 * report's own references are not shown; the header's one copy-diagnostics action carries them all.
 */
export const InvestigationPreview: React.FC<{
  sessionId: string;
  row: Pick<InvestigationArtifactRow, 'artifactId' | 'contentHash'> &
    Partial<Pick<InvestigationArtifactRow, 'createdAt' | 'title' | 'degraded' | 'kind' | 'status'>>;
  onClose: () => void;
  /** Where focus goes on close when the control that opened the record has since been replaced. */
  fallbackFocusRef?: RefObject<HTMLElement>;
}> = ({ sessionId, row, onClose, fallbackFocusRef }) => {
  const { t } = useI18n();
  const api = useElectronApi();
  const read = useAsyncValue(
    row.contentHash ? JSON.stringify([sessionId, row.artifactId, row.contentHash]) : null,
    () =>
      readInvestigationArtifact(api, {
        sessionId,
        artifactId: row.artifactId,
        expectedHash: row.contentHash!,
      }),
  );
  const result: InvestigationReadIpcResult | null =
    read.status === 'ready'
      ? read.value
      : read.status === 'error'
        ? { ok: false, status: 'error', error: errorDetail(read.error) }
        : null;
  const status: PreviewStatus =
    read.status === 'idle' ? 'empty' : read.status === 'loading' ? 'loading' : result!.status;

  const hash = result?.contentHash || row.contentHash;
  const manifest = result?.manifest;
  const heading =
    manifest?.title ||
    row.title ||
    t(
      row.kind
        ? (`control.rightRail.artifacts.kind.${row.kind}` as TranslationKey)
        : 'control.rightRail.artifacts.title',
    );
  const recordStatus = manifest?.status ?? row.status;
  const integrityFailed = status === 'hash-mismatch' || status === 'degraded' || row.degraded;
  const statement = manifest?.kind === 'report' ? '' : recordText(result?.record);
  const bareHash = bareInvestigationHash(hash);
  const report = result?.record && manifest?.kind === 'report' ? (result.record as InvestigationReport) : null;
  const facts = previewDiagnosticFacts({ row, manifest, status, bareHash, report }, t);

  return (
    <TaskDialog
      open
      title={heading}
      onClose={onClose}
      fallbackFocusRef={fallbackFocusRef}
      headerActions={<CopyDiagnosticsMenu facts={facts} testId="investigation-preview-diagnostics" />}
      closeLabel={t('control.rightRail.artifacts.preview.close')}
      size={(manifest?.kind ?? row.kind) === 'report' ? 'lg' : 'md'}
      dataTestId="investigation-preview"
      className="investigation-preview-content"
    >
      {recordStatus && (
        <div className="investigation-preview-status">
          <Badge variant="outline">{t(`control.rightRail.artifacts.status.${recordStatus}` as TranslationKey)}</Badge>
        </div>
      )}
      {integrityFailed ? (
        <InlineError data-testid="investigation-preview-integrity" detail={result?.error}>
          {t(
            status === 'hash-mismatch'
              ? 'control.rightRail.artifacts.preview.integrity.hashMismatch'
              : 'control.rightRail.artifacts.preview.integrity.degraded',
          )}
        </InlineError>
      ) : null}
      {status === 'error' ? <InlineError detail={result?.error}>{t('app.error.loadFailed')}</InlineError> : null}
      {status === 'loading' ? <Skeleton count={4} /> : null}
      {status === 'empty' ? (
        <p className="investigation-preview-message">{t('control.rightRail.artifacts.preview.empty')}</p>
      ) : null}
      {report ? <InvestigationReportView report={report} resolved={result?.resolvedReport} /> : null}
      {statement ? <p className="investigation-preview-statement">{statement}</p> : null}
    </TaskDialog>
  );
};
