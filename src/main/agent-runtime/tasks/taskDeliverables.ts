/**
 * taskDeliverables — what a Task result owes its completion requirements. Every requirement key must carry a value;
 * an evidence key's value names the investigation records that support the deliverable, which settlement dereferences.
 */

import type { CompletionRequirement } from '../../sessions/run/planTaskRequirements';

/** Requirement keys the outputs leave empty. */
export function missingRequirementKeys(
  requirements: readonly CompletionRequirement[],
  outputs: Readonly<Record<string, string>>,
): string[] {
  return requirements.filter((requirement) => !outputs[requirement.key]).map((requirement) => requirement.key);
}

/** The keys alone, as the delegation trace shows them. */
export function requirementKeys(requirements: readonly CompletionRequirement[]): string[] {
  return requirements.map((requirement) => requirement.key);
}

/** The record IDs an evidence value lists: comma- or line-separated, each once. */
export function evidenceRecordIds(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\n]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export interface EvidenceOutput {
  key: string;
  recordIds: string[];
}

/** Each filled evidence key with the record IDs its value lists; empty keys are reported as missing instead. */
export function evidenceOutputs(
  requirements: readonly CompletionRequirement[],
  outputs: Readonly<Record<string, string>>,
): EvidenceOutput[] {
  return requirements.flatMap((requirement) => {
    const value = outputs[requirement.key];
    if (requirement.kind !== 'evidence' || !value) return [];
    return [{ key: requirement.key, recordIds: evidenceRecordIds(value) }];
  });
}

export interface UnresolvedEvidenceRecord {
  recordId: string;
  problem: string;
}

/** Resolves record IDs against the session's investigation records; returns the ones that name no current record. */
export type EvidenceRecordCheck = (recordIds: readonly string[]) => Promise<UnresolvedEvidenceRecord[]>;

/** Evidence keys whose value names a record that does not resolve, with the key, the ID and why. */
export async function unresolvedEvidenceOutputs(
  requirements: readonly CompletionRequirement[],
  outputs: Readonly<Record<string, string>>,
  check: EvidenceRecordCheck,
): Promise<Array<{ key: string; unresolved: UnresolvedEvidenceRecord[] }>> {
  const failures: Array<{ key: string; unresolved: UnresolvedEvidenceRecord[] }> = [];
  for (const output of evidenceOutputs(requirements, outputs)) {
    const unresolved = output.recordIds.length
      ? await check(output.recordIds)
      : [{ recordId: '', problem: 'lists no record ID' }];
    if (unresolved.length) failures.push({ key: output.key, unresolved });
  }
  return failures;
}

export function describeUnresolvedEvidence(failure: { key: string; unresolved: UnresolvedEvidenceRecord[] }): string {
  const items = failure.unresolved.map((item) =>
    item.recordId ? `${JSON.stringify(item.recordId)} ${item.problem}` : item.problem,
  );
  return `${JSON.stringify(failure.key)} (evidence): ${items.join('; ')}`;
}
