/**
 * DelegationMaterials — a delegation names what it is about by record ID (a Claim, Experiment or Evidence ID, or a Task
 * whose evidence deliverables name them). Main resolves each to its current record and grants it; for a review it
 * first checks the review-materials table, so a review that would lack its materials never starts. A Task that must be
 * independent of other Tasks receives each source Task's settled result the same way, with the open Challenges that
 * dispute it for the review to settle.
 */

import { AppError } from '@shared/errors/appError';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { isUnresolvedSubject, resolveInvestigationSubject } from '../../investigation/investigationSubjects';
import { reviewMaterialGaps, type ReviewMaterialReader } from '../../investigation/reviewMaterials';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import { appPathService } from '../../runtime/AppPathService';
import { agentManifestService } from '../../settings/agent-manifests/AgentManifestService';
import { TaskRegistry, createSessionTaskStore, type TaskStore } from '../tasks';
import { readIndependentTaskSources } from '../tasks/TaskExecutionRequirements';
import { evidenceOutputs } from '../tasks/taskDeliverables';
import { freezeDelegationCapsule, type DelegationCapsule } from './delegationCapsule';
import type { InvestigationSnapshot } from '../../investigation/InvestigationSnapshot';
import type { InvestigationSubject, UnresolvedSubject } from '../../investigation/investigationSubjects';

/** The skill whose review a delegation's subjects must be ready for. */
export const REVIEW_SKILL_ID = 'skeptic-review';

/** A Task names the records its settled evidence deliverables list; a record ID names itself. */
async function resolveSubject(
  snapshot: InvestigationSnapshot,
  registry: TaskRegistry,
  subjectId: string,
): Promise<Array<InvestigationSubject | UnresolvedSubject>> {
  const task = await registry.getTask(subjectId);
  if (!task) return [resolveInvestigationSubject(snapshot, subjectId)];
  const execution = task.currentExecutionId ? await registry.getExecution(task.currentExecutionId) : null;
  const recordIds = evidenceOutputs(task.completionRequirements, execution?.result?.outputs ?? {}).flatMap(
    (output) => output.recordIds,
  );
  if (!recordIds.length)
    return [
      {
        recordId: subjectId,
        problem: 'is a Task whose result names no record in an evidence deliverable and has no settled result',
        ...(execution?.result?.resultRef ? { grantUri: execution.result.resultRef } : {}),
      },
    ];
  return recordIds.map((recordId) => resolveInvestigationSubject(snapshot, recordId));
}

function materialReader(snapshot: InvestigationSnapshot): ReviewMaterialReader {
  return {
    lookup: snapshot.lookup(),
    executionEvidenceProblem: (experiment) => {
      try {
        snapshot.assertExecutionEvidence(experiment);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    artifactReadable: (uri, expectedHash) => {
      try {
        sessionArtifactResolver.read(snapshot.sessionId, uri, { expectedHash, limit: 1 });
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** A review: the capsule requires skeptic-review, or the target Agent preloads it. */
export const isReviewDelegation = (capsule: DelegationCapsule, targetSkills: readonly string[]): boolean =>
  capsule.requiredSkillIds.includes(REVIEW_SKILL_ID) || targetSkills.includes(REVIEW_SKILL_ID);

function isReview(capsule: DelegationCapsule, targetProfile: string, projectRootPath: string | null): boolean {
  const profile = agentManifestService
    .getEffectiveProfiles(appPathService.getRuntimePaths(), projectRootPath ?? undefined)
    .find((entry) => entry.id === targetProfile && entry.enabled);
  return isReviewDelegation(capsule, profile?.skills ?? []);
}

/**
 * The settled result of each Task the delegated Task must be independent of, and the open Challenges that dispute
 * those results: the review settles them, so it receives them to settle. An unsettled source starts nothing.
 */
async function independentSourceRefs(
  ownerSessionId: string,
  store: TaskStore,
  taskId: string,
): Promise<{ results: string[]; challenges: string[] }> {
  const task = await store.loadTask(taskId);
  if (!task?.executionRequirements?.independentOfTaskIds.length) return { results: [], challenges: [] };
  try {
    const sources = await readIndependentTaskSources(task, store);
    const challenges: string[] = [];
    for (const source of sources) {
      const result = (await store.loadExecution(source.executionId))?.result;
      for (const open of (result && (await store.openChallengesForResult?.(result))) || []) {
        const entry = (await investigationArtifactService.snapshot(ownerSessionId)).currentRecordVersion(
          'challenge',
          open.challengeId,
        );
        if (entry) challenges.push(entry.contentUri);
      }
    }
    return { results: sources.flatMap((source) => (source.resultRef ? [source.resultRef] : [])), challenges };
  } catch (error) {
    throw new AppError(
      'DELEGATION_MATERIALS_MISSING',
      `no review was started; Task ${taskId} reviews ${task.executionRequirements.independentOfTaskIds.join(', ')}: ${error instanceof Error ? error.message : String(error)} Settle the source Task with its result, then delegate again.`,
      { cause: error },
    );
  }
}

/**
 * Resolve `subjectIds` and add their current records to the grant, with the settled results of the Tasks the delegated
 * Task must be independent of. A subject that resolves to no current record, an unsettled source Task, or a review
 * subject missing any material the table requires, refuses the delegation before any execution exists.
 */
export async function admitDelegationSubjects(input: {
  ownerSessionId: string | null;
  /** The Task that will own the execution; empty for none. */
  taskId: string;
  capsule: DelegationCapsule;
  targetProfile: string;
  projectRootPath: string | null;
}): Promise<DelegationCapsule> {
  const { capsule, ownerSessionId } = input;
  const store = ownerSessionId ? createSessionTaskStore(ownerSessionId) : null;
  const sources =
    ownerSessionId && store && input.taskId
      ? await independentSourceRefs(ownerSessionId, store, input.taskId)
      : { results: [], challenges: [] };
  const notes: string[] = [];
  const subjectRefs = await admitSubjectRecords({ ...input, store, notes });
  if (!sources.results.length && !sources.challenges.length && !subjectRefs.length) return capsule;
  const admitted = freezeDelegationCapsule({
    ...capsule,
    inputArtifactRefs: [...new Set([...capsule.inputArtifactRefs, ...sources.results, ...subjectRefs])],
    challengeRefs: [...new Set([...capsule.challengeRefs, ...sources.challenges])],
  });
  if (notes.length) ADMISSION_NOTES.set(admitted, notes);
  return admitted;
}

const ADMISSION_NOTES = new WeakMap<DelegationCapsule, string[]>();

/** What admission did with the subjects of this admitted capsule that the parent did not ask for literally. */
export function delegationAdmissionNotes(capsule: DelegationCapsule): string[] {
  return ADMISSION_NOTES.get(capsule) ?? [];
}

async function admitSubjectRecords(input: {
  ownerSessionId: string | null;
  store: TaskStore | null;
  capsule: DelegationCapsule;
  targetProfile: string;
  projectRootPath: string | null;
  notes: string[];
}): Promise<string[]> {
  const { capsule, ownerSessionId, store } = input;
  if (!capsule.subjectIds?.length) return [];
  if (!ownerSessionId || !store)
    throw new AppError('DELEGATION_SUBJECT_UNRESOLVED', 'subjects are investigation records of a parent session.');
  const registry = new TaskRegistry(store);
  const snapshot = await investigationArtifactService.snapshot(ownerSessionId);
  const resolved = (await Promise.all(capsule.subjectIds.map((id) => resolveSubject(snapshot, registry, id)))).flat();
  // A record that is not a subject (a Claim set, an evidence pack, a report) or a Task without evidence deliverables is
  // granted as an input: the closure brings what it holds, and the parent is told.
  const asInputs = resolved.filter(isUnresolvedSubject).filter((item) => item.grantUri);
  const unresolved = resolved.filter(isUnresolvedSubject).filter((item) => !item.grantUri);
  if (unresolved.length)
    throw new AppError(
      'DELEGATION_SUBJECT_UNRESOLVED',
      `${unresolved.map((item) => `${item.recordId} ${item.problem}`).join('; ')}. Name current Claim, Experiment or Evidence IDs, or a Task whose evidence deliverables list them.`,
    );
  const subjects = resolved.filter((item): item is InvestigationSubject => !isUnresolvedSubject(item));
  if (isReview(capsule, input.targetProfile, input.projectRootPath)) {
    const reader = materialReader(snapshot);
    const missing = subjects.flatMap((subject) => {
      const gaps = reviewMaterialGaps(reader, subject);
      return gaps.length
        ? [`${subject.recordId} (${subject.kind}): ${gaps.map((gap) => `${gap.material} — ${gap.reason}`).join('; ')}`]
        : [];
    });
    if (missing.length)
      throw new AppError(
        'DELEGATION_MATERIALS_MISSING',
        `no review was started; its materials are missing: ${missing.join(' | ')}. Produce the missing material or narrow the subjects, then delegate again.`,
      );
  }
  if (asInputs.length)
    input.notes.push(
      `Granted as inputs, not review subjects: ${asInputs.map((item) => `${item.recordId} → ${item.grantUri}`).join(', ')}.`,
    );
  return [...subjects.map((subject) => subject.entry.contentUri), ...asInputs.map((item) => item.grantUri!)];
}
