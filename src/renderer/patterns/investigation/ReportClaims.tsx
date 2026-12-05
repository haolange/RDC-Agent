import React from 'react';
import { useI18n } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { compareRootCauses, type RootCauseLine } from './investigationReportModel';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';

const prefix = 'investigationReader.report' as const;

export const RootCauseList: React.FC<{ lines: readonly RootCauseLine[] }> = ({ lines }) => {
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
export const SingleClaim: React.FC<{ claim: ClaimRecord }> = ({ claim }) => {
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
export const ClaimComparison: React.FC<{ claims: readonly ClaimRecord[] }> = ({ claims }) => {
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
