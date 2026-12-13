/**
 * taskDeliverables — what a Task result owes its completion requirements. Every requirement key must carry a value;
 * an evidence key's value names the investigation records that support the deliverable, which settlement dereferences.
 */

import type { CompletionRequirement } from '@shared/types/taskExecution';
import type { TaskExecutionRecord, TaskRecord } from './TaskContracts';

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

/** One required output with the completed Tasks whose current result fills its key, and the value each returned. */
export interface RequiredOutputFill {
  requirement: CompletionRequirement;
  fillers: Array<{ taskId: string; value: string }>;
  /** Tasks whose current completed result carries the key but that no longer hold as completed, with why. */
  stale: Array<{ taskId: string; reason: string }>;
}

/**
 * Who fills each output an approved plan requires: any completed Task whose current result carries the key. The plan
 * names the outputs, not the Tasks, so General may organise and reorganise the work that fills them. Read against the
 * consistent snapshot, a Task whose completion no longer holds is not completed and is listed as stale.
 */
export function requiredOutputFills(
  outputs: readonly CompletionRequirement[],
  tasks: readonly TaskRecord[],
  executions: readonly TaskExecutionRecord[],
): RequiredOutputFill[] {
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const results = tasks.flatMap((task) => {
    const execution = task.currentExecutionId ? byId.get(task.currentExecutionId) : undefined;
    return execution?.status === 'completed' && execution.result ? [{ task, outputs: execution.result.outputs }] : [];
  });
  return outputs.map((requirement) => {
    const carrying = results.filter(({ outputs: values }) => values[requirement.key]);
    return {
      requirement,
      fillers: carrying
        .filter(({ task }) => task.status === 'completed')
        .map(({ task, outputs: values }) => ({ taskId: task.id, value: values[requirement.key]! })),
      stale: carrying
        .filter(({ task }) => task.status !== 'completed')
        .map(({ task }) => ({ taskId: task.id, reason: task.statusReason ?? task.status })),
    };
  });
}
