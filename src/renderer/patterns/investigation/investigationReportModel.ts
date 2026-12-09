import type { ClaimRecord, InvestigationReport } from '@shared/types/renderdocInvestigation';
import type { DiagnosticFact } from '../CopyDiagnostics';
import type { Translator } from '../../i18n/messages';

type RootCause = NonNullable<ClaimRecord['rootCause']>;
export type RootCauseField = keyof RootCause;
type ScopeField = keyof ClaimRecord['scope'];

export const ROOT_CAUSE_FIELDS: readonly RootCauseField[] = [
  'trigger',
  'faultLocation',
  'failureMechanism',
  'propagation',
  'manifestation',
  'scope',
  'counterfactualEvidence',
];
const SCOPE_FIELDS: readonly ScopeField[] = ['capture', 'pass', 'eventId', 'resourceId', 'device', 'api', 'notes'];

export type RootCauseLine = readonly [field: RootCauseField, value: string];

export interface RootCauseComparison {
  /** Fields every claim with a root cause gives the same value: the mechanism they share, read once. */
  shared: RootCauseLine[];
  /** Each claim's remaining fields, keyed by claim id. */
  distinct: ReadonlyMap<string, RootCauseLine[]>;
}

const lines = (cause: RootCause | undefined, keep: (field: RootCauseField) => boolean): RootCauseLine[] =>
  cause
    ? ROOT_CAUSE_FIELDS.filter((field) => keep(field) && cause[field].trim()).map(
        (field) => [field, cause[field].trim()] as const,
      )
    : [];

/**
 * Several claims about one problem repeat most of their root cause. The fields they all state alike are lifted out
 * as the shared mechanism, so each claim keeps only what sets it apart; with fewer than two root causes nothing is
 * shared.
 */
export function compareRootCauses(claims: readonly ClaimRecord[]): RootCauseComparison {
  const causes = claims.flatMap((claim) => (claim.rootCause ? [claim.rootCause] : []));
  const sharedFields = new Set(
    causes.length < 2
      ? []
      : ROOT_CAUSE_FIELDS.filter((field) => {
          const value = causes[0]![field].trim();
          return value && causes.every((cause) => cause[field].trim() === value);
        }),
  );
  return {
    shared: lines(causes[0], (field) => sharedFields.has(field)),
    distinct: new Map(
      claims.map((claim) => [claim.claimId, lines(claim.rootCause, (field) => !sharedFields.has(field))]),
    ),
  };
}

/** Where the report's conclusions hold: each scope field once, with every distinct value its claims give. */
export function reportScope(claims: readonly ClaimRecord[]): Array<readonly [field: ScopeField, value: string]> {
  return SCOPE_FIELDS.flatMap((field) => {
    const values = [...new Set(claims.map((claim) => claim.scope[field]?.trim()).filter(Boolean))];
    return values.length ? [[field, values.join(' · ')] as const] : [];
  });
}

/** What a report adds to its dialog's diagnostics: the records it rests on and how it settled. */
export function reportDiagnosticFacts(report: InvestigationReport, t: Translator): DiagnosticFact[] {
  const prefix = 'investigationReader.report' as const;
  const contract = report.reportContract;
  return [
    { label: t(`${prefix}.evidenceIds`), value: report.evidenceIds.join(' · ') },
    { label: t(`${prefix}.experimentIds`), value: report.experimentIds.join(' · ') },
    { label: t(`${prefix}.artifactIds`), value: contract?.artifactIds.join(' · ') },
    { label: t(`${prefix}.references`), value: contract?.links },
    { label: t(`${prefix}.status`), value: contract?.status },
    { label: t(`${prefix}.candidateStatus`), value: contract?.candidateStatus },
    ...(report.waivedChecks ?? []).map((check) => ({
      label: t(`${prefix}.waivedChecks`),
      value: `${check.check} · ${check.userMessageId} · ${check.reason}`,
    })),
  ];
}
