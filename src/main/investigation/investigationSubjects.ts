/**
 * investigationSubjects — a record ID as a model writes it (a Claim, Evidence or Experiment ID, or the artifact ID of
 * such a record), resolved to the one current record that carries it. Task evidence outputs and delegation subjects
 * resolve through this same rule.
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
  /** A record that is not a subject but can be read as an input: its current content URI. */
  grantUri?: string;
}

export interface SubjectRecordLookup {
  currentRecordVersion(sessionId: string, kind: SubjectRecordKind, recordKey: string): InvestigationIndexEntry | null;
  indexEntry(sessionId: string, artifactId: string): InvestigationIndexEntry | null;
}

function isSubjectKind(kind: string): kind is SubjectRecordKind {
  return (SUBJECT_RECORD_KINDS as readonly string[]).includes(kind);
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
  if (matches.length)
    return {
      recordId,
      problem: `is carried by a current ${matches.map((match) => `${match.kind} (${match.entry.contentUri})`).join(' and a current ')}; put the URI of the one you mean in inputArtifactRefs`,
    };
  const artifact = lookup.indexEntry(sessionId, recordId);
  if (!artifact) return { recordId, problem: 'names no current Claim, Evidence or Experiment' };
  if (!isSubjectKind(artifact.kind))
    return {
      recordId,
      problem: `is the artifact of a ${artifact.kind} record, which is not a subject; grant ${artifact.contentUri} in inputArtifactRefs instead`,
      grantUri: artifact.contentUri,
    };
  const entry = lookup.currentRecordVersion(sessionId, artifact.kind, artifact.recordKey);
  return entry
    ? { recordId: artifact.recordKey, kind: artifact.kind, entry }
    : { recordId, problem: `is a ${artifact.kind} artifact whose record ${artifact.recordKey} is no longer current` };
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
