/**
 * investigationSubjects — a record ID as a model writes it (a Claim, Evidence or Experiment ID), resolved to the one
 * current record that carries it. Task evidence outputs and delegation subjects resolve through this same rule.
 */

import type { InvestigationIndexEntry } from './investigationRecordKeys';

export const SUBJECT_RECORD_KINDS = ['claim', 'evidence', 'experiment'] as const;
export type SubjectRecordKind = (typeof SUBJECT_RECORD_KINDS)[number];

export interface InvestigationSubject {
  recordId: string;
  kind: SubjectRecordKind;
  entry: InvestigationIndexEntry;
}

export interface UnresolvedSubject {
  recordId: string;
  problem: string;
}

export interface SubjectRecordLookup {
  currentRecordVersion(sessionId: string, kind: SubjectRecordKind, recordKey: string): InvestigationIndexEntry | null;
}

/** The one current record carrying this ID; an ID carried by none, or by records of two kinds, does not resolve. */
export function resolveInvestigationSubject(
  lookup: SubjectRecordLookup,
  sessionId: string,
  recordId: string,
): InvestigationSubject | UnresolvedSubject {
  const matches = SUBJECT_RECORD_KINDS.flatMap((kind) => {
    const entry = lookup.currentRecordVersion(sessionId, kind, recordId);
    return entry ? [{ recordId, kind, entry }] : [];
  });
  if (matches.length === 1) return matches[0]!;
  return {
    recordId,
    problem: matches.length
      ? `is carried by a current ${matches.map((match) => match.kind).join(' and a current ')}; name a record whose ID is unique`
      : 'names no current Claim, Evidence or Experiment',
  };
}

export function isUnresolvedSubject(value: InvestigationSubject | UnresolvedSubject): value is UnresolvedSubject {
  return 'problem' in value;
}

export function unresolvedSubjects(
  lookup: SubjectRecordLookup,
  sessionId: string,
  recordIds: readonly string[],
): UnresolvedSubject[] {
  return recordIds
    .map((recordId) => resolveInvestigationSubject(lookup, sessionId, recordId))
    .filter(isUnresolvedSubject);
}
