import React from 'react';
import { useI18n } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { compareRootCauses, reportScope, type RootCauseLine } from './investigationReportModel';
import type {
  ClaimRecord,
  ExperimentRecord,
  InvestigationReport,
  ResolvedInvestigationReport,
} from '@shared/types/renderdocInvestigation';

const prefix = 'control.rightRail.artifacts.preview.report' as const;
const NOTHING_RESOLVED: ResolvedInvestigationReport = {
  claims: [],
  experiments: [],
  missing: { claims: 0, experiments: 0 },
};

const ReportSection: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section>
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

const RootCauseList: React.FC<{ lines: readonly RootCauseLine[] }> = ({ lines }) => {
  const { t } = useI18n();
  return (
    <dl className="investigation-report-pairs">
      {lines.map(([field, value]) => (
        <div key={field}>
          <dt>{t(`${prefix}.rootCause.${field}`)}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
};

const ClaimBadges: React.FC<{ claim: ClaimRecord }> = ({ claim }) => {
  const { t } = useI18n();
  return (
    <span className="investigation-report-claim-tags">
      <Badge variant="outline">{t(`${prefix}.verification.${claim.verification}`)}</Badge>
      {claim.decision ? <Badge variant="outline">{t(`${prefix}.decision.${claim.decision.verdict}`)}</Badge> : null}
    </span>
  );
};

/** One claim reads as itself: the statement, how far it is verified, and its root cause in full. */
const SingleClaim: React.FC<{ claim: ClaimRecord }> = ({ claim }) => {
  const { t } = useI18n();
  const cause = compareRootCauses([claim]).distinct.get(claim.claimId) ?? [];
  return (
    <div className="investigation-report-claim">
      <p>{claim.statement}</p>
      <ClaimBadges claim={claim} />
      {cause.length ? (
        <>
          <h4>{t(`${prefix}.rootCause`)}</h4>
          <RootCauseList lines={cause} />
        </>
      ) : null}
    </div>
  );
};

/** Several claims share one mechanism, written once; the table compares only what differs between them. */
const ClaimComparison: React.FC<{ claims: readonly ClaimRecord[] }> = ({ claims }) => {
  const { t } = useI18n();
  const { shared, distinct } = compareRootCauses(claims);
  return (
    <>
      {shared.length ? (
        <>
          <h4>{t(`${prefix}.sharedMechanism`)}</h4>
          <RootCauseList lines={shared} />
        </>
      ) : null}
      <div className="investigation-report-table-frame">
        <table className="investigation-report-table">
          <thead>
            <tr>
              <th scope="col">{t(`${prefix}.claim`)}</th>
              <th scope="col">{t(`${prefix}.claimVerification`)}</th>
              <th scope="col">{t(`${prefix}.claimDifferences`)}</th>
            </tr>
          </thead>
          <tbody>
            {claims.map((claim) => {
              const differences = distinct.get(claim.claimId) ?? [];
              return (
                <tr key={claim.claimId}>
                  <td>{claim.statement}</td>
                  <td>
                    <ClaimBadges claim={claim} />
                  </td>
                  <td>{differences.length ? <RootCauseList lines={differences} /> : null}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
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

/**
 * A report reads in the order a reviewer checks it: the conclusion and where it holds, the evidence, the claims, how
 * they were verified, then what is still open. Record references stay with the dialog's copy-diagnostics action.
 */
export const InvestigationReportView: React.FC<{
  report: InvestigationReport;
  resolved?: ResolvedInvestigationReport;
}> = ({ report, resolved = NOTHING_RESOLVED }) => {
  const { t } = useI18n();
  const contract = report.reportContract;
  const missing = t(`${prefix}.notRecorded`);
  const text = (value: string | undefined) => value?.trim() || missing;
  const debuggerMission = report.mission === 'debugger';
  const conclusion = contract?.conclusion.trim() || report.summary.trim();
  const scope = reportScope(resolved.claims);
  const { claims, experiments } = resolved;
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
      </ReportSection>
      <ReportSection title={t(`${prefix}.limits`)}>
        <p>{text(contract?.limitations)}</p>
      </ReportSection>
    </article>
  );
};
