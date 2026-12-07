import { InvestigationError } from './investigationErrors';
import type {
  EvidenceRecord,
  InvestigationReport,
  ResolvedInvestigationReport,
} from '@shared/types/renderdocInvestigation';
import type { InvestigationLookup } from './investigationInvariants';

/** Failures of one related record; a store-wide failure (index, storage, degraded) still fails the read. */
const RECORD_UNREADABLE: ReadonlySet<string> = new Set([
  'INVESTIGATION_NOT_FOUND',
  'INVESTIGATION_SCHEMA_INVALID',
  'INVESTIGATION_REF_UNRESOLVED',
  'INVESTIGATION_HASH_MISMATCH',
  'INVESTIGATION_INVARIANT_VIOLATION',
]);

/** Whether a failure belongs to one record (gone, changed or no longer valid) rather than to the whole store. */
export function isRecordUnreadable(error: unknown): error is InvestigationError {
  return error instanceof InvestigationError && RECORD_UNREADABLE.has(error.code);
}

/** A related record a reader names, or nothing when it is gone or no longer passes its own checks. */
export function readableRecord<T>(read: () => T | null): T[] {
  try {
    const record = read();
    return record ? [record] : [];
  } catch (error) {
    if (isRecordUnreadable(error)) return [];
    throw error;
  }
}

/**
 * The claims, experiments and evidence a report names, as the session holds them now. The evidence closure is the
 * report's own evidence and the evidence its claims rest on. A record that no longer resolves, or no longer passes its
 * checks, is counted rather than dropped in silence and never makes the report itself unreadable.
 */
export function resolveReport(lookup: InvestigationLookup, report: InvestigationReport): ResolvedInvestigationReport {
  const claims = report.claimIds.flatMap((id) => readableRecord(() => lookup.getClaim(id)));
  const experiments = report.experimentIds.flatMap((id) => readableRecord(() => lookup.getExperiment(id)));
  const evidenceIds = [...new Set([...report.evidenceIds, ...claims.flatMap((claim) => claim.evidenceIds ?? [])])];
  const evidence: EvidenceRecord[] = evidenceIds.flatMap((id) => readableRecord(() => lookup.getEvidence(id)));
  return {
    claims,
    experiments,
    evidence,
    missing: {
      claims: report.claimIds.length - claims.length,
      experiments: report.experimentIds.length - experiments.length,
      evidence: evidenceIds.length - evidence.length,
    },
  };
}
