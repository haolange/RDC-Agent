import {
  bareInvestigationHash,
  type InvestigationReadIpcResult,
  type InvestigationReport,
} from '@shared/types/renderdocInvestigation';
import { reportDiagnosticFacts } from './investigationReportModel';
import type { Translator } from '../../i18n/messages';
import type { DiagnosticFact } from '../CopyDiagnostics';

export type ReaderStatus = 'loading' | 'ready' | 'degraded' | 'error' | 'hash-mismatch';

/**
 * Everything the reader keeps off screen, for its one copy-diagnostics action: the record's id, hash, version time,
 * load state and superseded record, then the references a report rests on.
 */
export function readerDiagnosticFacts(
  {
    artifactId,
    contentHash,
    createdAt,
    manifest,
    status,
    report,
  }: {
    artifactId: string;
    contentHash: string;
    createdAt: string | undefined;
    manifest: InvestigationReadIpcResult['manifest'];
    status: ReaderStatus;
    report: InvestigationReport | null;
  },
  t: Translator,
): DiagnosticFact[] {
  const bareHash = bareInvestigationHash(contentHash);
  return [
    { label: 'ID', value: artifactId },
    { label: t('investigationReader.hash'), value: bareHash ? `sha256:${bareHash}` : null },
    { label: t('investigationReader.version'), value: manifest?.createdAt ?? createdAt },
    { label: t('investigationReader.stateLabel'), value: status },
    { label: t('investigationReader.supersedes'), value: manifest?.supersedes },
    ...(report ? reportDiagnosticFacts(report, t) : []),
  ];
}
