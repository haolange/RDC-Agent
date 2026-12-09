import React from 'react';
import { useI18n } from '../../i18n';
import { EvidenceImages } from './EvidenceImages';
import { ExperimentFigureView } from './ExperimentFigure';
import { figureHasContent } from './experimentFigureModel';
import { reportScope } from './investigationReportModel';
import { ClaimComparison, SingleClaim } from './ReportClaims';
import type {
  ExperimentRecord,
  InvestigationReport,
  ResolvedInvestigationReport,
} from '@shared/types/renderdocInvestigation';
import type { FigureImage, InvestigationFigures } from '@shared/types/investigationFigures';

const prefix = 'investigationReader.report' as const;

const REPORT_SECTION_CLASS_WAIVED = 'investigation-report-waived';

const ReportSection: React.FC<{ title: string; className?: string; children: React.ReactNode }> = ({
  title,
  className,
  children,
}) => (
  <section className={className}>
    <h3>{title}</h3>
    {children}
  </section>
);

/** Records the report names that no longer resolve: the section shows what remains and says how much is gone. */
const MissingRecords: React.FC<{ count: number }> = ({ count }) => {
  const { t } = useI18n();
  return count ? (
    <p className="investigation-report-missing" role="note">
      {t(`${prefix}.missingRecords`, { count })}
    </p>
  ) : null;
};

/** Each experiment as the intervention it made, the variables it changed, what it showed and whether that held. */
const ExperimentTable: React.FC<{ experiments: readonly ExperimentRecord[] }> = ({ experiments }) => {
  const { t } = useI18n();
  return (
    <div className="investigation-report-table-frame">
      <table className="investigation-report-table">
        <thead>
          <tr>
            <th scope="col">{t(`${prefix}.experimentIntervention`)}</th>
            <th scope="col">{t(`${prefix}.experimentChanged`)}</th>
            <th scope="col">{t(`${prefix}.experimentResult`)}</th>
            <th scope="col">{t(`${prefix}.experimentAccepted`)}</th>
          </tr>
        </thead>
        <tbody>
          {experiments.map((experiment) => (
            <tr key={experiment.experimentId}>
              <td>{experiment.intervention.type}</td>
              <td>{experiment.changedVariables.join(t('chat.listSeparator'))}</td>
              <td>{experiment.result?.summary ?? t(`${prefix}.experimentPending`)}</td>
              <td>
                {experiment.result
                  ? t(experiment.result.accepted ? `${prefix}.experimentAcceptedYes` : `${prefix}.experimentAcceptedNo`)
                  : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/** The images the report's evidence cites, each once, and how many cited results could not be read for them. */
function closureImages(figures: InvestigationFigures | undefined): { images: FigureImage[]; unreadable: number } {
  const byUri = new Map<string, FigureImage>();
  let unreadable = 0;
  for (const evidence of figures?.evidence ?? []) {
    unreadable += evidence.unreadableRefs;
    for (const image of evidence.images) if (!byUri.has(image.uri)) byUri.set(image.uri, image);
  }
  return { images: [...byUri.values()], unreadable };
}

/** Each experiment with something to show beyond its table row: its intervention as the heading, then its figure. */
const ExperimentFigures: React.FC<{
  sessionId: string;
  experiments: readonly ExperimentRecord[];
  figures: InvestigationFigures | undefined;
}> = ({ sessionId, experiments, figures }) => (
  <>
    {experiments.map((experiment) => {
      const figure = figures?.experiments.find((entry) => entry.experimentId === experiment.experimentId);
      if (!figure || !figureHasContent(figure)) return null;
      return (
        <div key={experiment.experimentId} className="investigation-report-experiment">
          <h4>{experiment.intervention.type}</h4>
          <ExperimentFigureView sessionId={sessionId} experiment={experiment} figure={figure} />
        </div>
      );
    })}
  </>
);

/**
 * A report reads in the order a reviewer checks it: the conclusion and where it holds, the evidence with its images,
 * the claims, how they were verified with each experiment's receipts and figures, then what is still open. Record
 * references stay with the reader's copy-diagnostics action.
 */
export const ReportReviewPage: React.FC<{
  sessionId: string;
  report: InvestigationReport;
  resolved: ResolvedInvestigationReport;
  figures?: InvestigationFigures;
}> = ({ sessionId, report, resolved, figures }) => {
  const { t } = useI18n();
  const contract = report.reportContract;
  const missing = t(`${prefix}.notRecorded`);
  const text = (value: string | undefined) => value?.trim() || missing;
  const debuggerMission = report.mission === 'debugger';
  const conclusion = contract?.conclusion.trim() || report.summary.trim();
  const scope = reportScope(resolved.claims);
  const { claims, experiments } = resolved;
  const evidenceImages = closureImages(figures);
  return (
    <article className="investigation-report" aria-label={t(`${prefix}.title`)}>
      <ReportSection title={t(`${prefix}.conclusion`)}>
        <p>{conclusion || missing}</p>
        {contract && report.summary.trim() && report.summary.trim() !== conclusion ? <p>{report.summary}</p> : null}
        {scope.length ? (
          <>
            <h4>{t(`${prefix}.scope`)}</h4>
            <dl className="investigation-report-pairs">
              {scope.map(([field, value]) => (
                <div key={field}>
                  <dt>{t(`${prefix}.scopeField.${field}`)}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </>
        ) : null}
      </ReportSection>
      <ReportSection title={t(debuggerMission ? `${prefix}.evidence` : `${prefix}.evidenceGeneral`)}>
        <p>{text(contract?.evidence)}</p>
        <MissingRecords count={resolved.missing.evidence} />
        <EvidenceImages sessionId={sessionId} images={evidenceImages.images} unreadable={evidenceImages.unreadable} />
      </ReportSection>
      <ReportSection title={t(debuggerMission ? `${prefix}.claims` : `${prefix}.claimsGeneral`)}>
        <MissingRecords count={resolved.missing.claims} />
        {claims.length === 1 ? <SingleClaim claim={claims[0]!} /> : null}
        {claims.length > 1 ? <ClaimComparison claims={claims} /> : null}
        {claims.length === 0 && !resolved.missing.claims ? <p>{missing}</p> : null}
      </ReportSection>
      <ReportSection title={t(debuggerMission ? `${prefix}.experiment` : `${prefix}.experimentGeneral`)}>
        <p>{text(contract?.verification)}</p>
        <MissingRecords count={resolved.missing.experiments} />
        {experiments.length ? <ExperimentTable experiments={experiments} /> : null}
        <ExperimentFigures sessionId={sessionId} experiments={experiments} figures={figures} />
      </ReportSection>
      {report.waivedChecks?.length ? (
        <ReportSection title={t(`${prefix}.waivedChecks`)} className={REPORT_SECTION_CLASS_WAIVED}>
          <ul className="investigation-reader-items" data-testid="investigation-report-waived-list">
            {report.waivedChecks.map((item) => (
              <li key={`${item.check}:${item.userMessageId}`}>
                {item.check === 'independent_verifier' ? (
                  <strong>{t(`${prefix}.independentVerification`)} · </strong>
                ) : null}
                {item.reason}
              </li>
            ))}
          </ul>
        </ReportSection>
      ) : null}
      <ReportSection title={t(`${prefix}.limits`)}>
        <p>{text(contract?.limitations)}</p>
      </ReportSection>
    </article>
  );
};
