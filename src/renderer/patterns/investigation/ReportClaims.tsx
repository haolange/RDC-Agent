import React from 'react';
import { useI18n } from '../../i18n';
import { Badge } from '../../ui/Badge';
import { compareRootCauses, type RootCauseLine } from './investigationReportModel';
import type { ClaimRecord } from '@shared/types/renderdocInvestigation';

const prefix = 'investigationReader.report' as const;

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

export const ReportClaims: React.FC<{ claims: readonly ClaimRecord[] }> = ({ claims }) => {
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
      {claims.map((claim) => {
        const cause = distinct.get(claim.claimId)!;
        return (
          <div key={claim.claimId} className="investigation-report-claim">
            <p>{claim.statement}</p>
            <ClaimBadges claim={claim} />
            {cause.length ? (
              <>
                <h4>{t(claims.length === 1 ? `${prefix}.rootCause` : `${prefix}.claimDifferences`)}</h4>
                <RootCauseList lines={cause} />
              </>
            ) : null}
          </div>
        );
      })}
    </>
  );
};
