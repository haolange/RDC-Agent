import { useI18n } from '../../i18n';
import { InlineError } from '../../ui/InlineError';
import { EvidenceImages } from './EvidenceImages';
import { ExperimentFigureView } from './ExperimentFigure';
import { KnowledgeProposalPage } from './KnowledgeProposalPage';
import { ReportReviewPage } from './ReportReviewPage';
import { VisualReportPage } from './VisualReportPage';
import type {
  EvidencePack,
  EvidenceRecord,
  ExperimentRecord,
  InvestigationReadIpcResult,
  InvestigationReport,
  KnowledgeProposal,
} from '@shared/types/renderdocInvestigation';
import type { InvestigationFigures } from '@shared/types/investigationFigures';

/** The sentence a record is about: its statement or summary, whichever it carries. */
const recordText = (record: unknown): string => {
  if (!record || typeof record !== 'object') return '';
  const fields = record as Record<string, unknown>;
  const text = [fields.statement, fields.summary].find((value) => typeof value === 'string' && value.trim());
  return typeof text === 'string' ? text.trim() : '';
};

function EvidenceFigures({
  sessionId,
  figures,
  evidenceIds,
}: {
  sessionId: string;
  figures: InvestigationFigures | undefined;
  evidenceIds: readonly string[];
}) {
  const shown = (figures?.evidence ?? []).filter((entry) => evidenceIds.includes(entry.evidenceId));
  return (
    <EvidenceImages
      sessionId={sessionId}
      images={shown.flatMap((entry) => entry.images)}
      unreadable={shown.reduce((sum, entry) => sum + entry.unreadableRefs, 0)}
    />
  );
}

/**
 * A verified record as the reader shows it: a report as its review page, a visual report as its laid-out page, a
 * knowledge proposal item by item, an experiment with its receipts and figure, evidence with the images it cites, and
 * any other record as its own statement.
 */
export function InvestigationRecordBody({
  sessionId,
  result,
  readerTitle,
}: {
  sessionId: string;
  result: Required<Pick<InvestigationReadIpcResult, 'manifest' | 'record'>> & InvestigationReadIpcResult;
  readerTitle: string;
}) {
  const { t } = useI18n();
  const { manifest, record, figures } = result;
  switch (manifest.kind) {
    case 'report':
      return result.resolvedReport ? (
        <ReportReviewPage
          sessionId={sessionId}
          report={record as InvestigationReport}
          resolved={result.resolvedReport}
          figures={figures}
        />
      ) : (
        <InlineError>{t('app.error.loadFailed')}</InlineError>
      );
    case 'visual_report':
      return result.visualReport ? (
        <VisualReportPage sessionId={sessionId} view={result.visualReport} readerTitle={readerTitle} />
      ) : (
        <InlineError>{t('app.error.loadFailed')}</InlineError>
      );
    case 'knowledge_proposal':
      return <KnowledgeProposalPage sessionId={sessionId} proposal={record as KnowledgeProposal} />;
    case 'experiment': {
      const experiment = record as ExperimentRecord;
      const figure = figures?.experiments.find((entry) => entry.experimentId === experiment.experimentId);
      return (
        <>
          {experiment.result?.summary ? (
            <p className="investigation-reader-statement">{experiment.result.summary}</p>
          ) : null}
          {figure ? <ExperimentFigureView sessionId={sessionId} experiment={experiment} figure={figure} /> : null}
        </>
      );
    }
    case 'evidence': {
      const evidence = record as EvidenceRecord;
      return (
        <>
          <p className="investigation-reader-statement">{evidence.summary}</p>
          <EvidenceFigures sessionId={sessionId} figures={figures} evidenceIds={[evidence.evidenceId]} />
        </>
      );
    }
    case 'evidence_pack': {
      const pack = record as EvidencePack;
      return (
        <>
          <ul className="investigation-reader-items">
            {pack.items.map((item) => (
              <li key={item.evidenceId}>{item.summary}</li>
            ))}
          </ul>
          <EvidenceFigures
            sessionId={sessionId}
            figures={figures}
            evidenceIds={pack.items.map((item) => item.evidenceId)}
          />
        </>
      );
    }
    default: {
      const statement = recordText(record);
      return statement ? <p className="investigation-reader-statement">{statement}</p> : null;
    }
  }
}
