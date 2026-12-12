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
import type { InvestigationSubject, UnresolvedSubject } from '../../investigation/investigationSubjects';

/** The skill whose review a delegation's subjects must be ready for. */
export const REVIEW_SKILL_ID = 'skeptic-review';

/** A Task names the records its settled evidence deliverables list; a record ID names itself. */
async function resolveSubject(
  ownerSessionId: string,
  registry: TaskRegistry,
  subjectId: string,
): Promise<Array<InvestigationSubject | UnresolvedSubject>> {
  const task = await registry.getTask(subjectId);
  if (!task) return [resolveInvestigationSubject(investigationArtifactService, ownerSessionId, subjectId)];
  const execution = task.currentExecutionId ? await registry.getExecution(task.currentExecutionId) : null;
  const recordIds = evidenceOutputs(task.completionRequirements, execution?.result?.outputs ?? {}).flatMap(
    (output) => output.recordIds,
  );
  if (!recordIds.length)
    return [{ recordId: subjectId, problem: 'is a Task whose result names no record in an evidence deliverable' }];
  return recordIds.map((recordId) =>
    resolveInvestigationSubject(investigationArtifactService, ownerSessionId, recordId),
  );
}

function materialReader(ownerSessionId: string): ReviewMaterialReader {
  return {
    lookup: investigationArtifactService.createLookup(ownerSessionId),
    executionEvidenceProblem: (experiment) => {
      try {
        investigationArtifactService.assertExecutionEvidence(ownerSessionId, experiment);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    artifactReadable: (uri, expectedHash) => {
      try {
        sessionArtifactResolver.read(ownerSessionId, uri, { expectedHash, limit: 1 });
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** A review: the capsule requires skeptic-review, or the target Agent preloads it. */
function isReview(capsule: DelegationCapsule, targetProfile: string, projectRootPath: string | null): boolean {
  if (capsule.requiredSkillIds.includes(REVIEW_SKILL_ID)) return true;
  const profile = agentManifestService
    .getEffectiveProfiles(appPathService.getRuntimePaths(), projectRootPath ?? undefined)
    .find((entry) => entry.id === targetProfile && entry.enabled);
  return profile?.skills.includes(REVIEW_SKILL_ID) === true;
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
        const entry = investigationArtifactService.currentRecordVersion(ownerSessionId, 'challenge', open.challengeId);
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
  const subjectRefs = await admitSubjectRecords({ ...input, store });
  if (!sources.results.length && !sources.challenges.length && !subjectRefs.length) return capsule;
  return freezeDelegationCapsule({
    ...capsule,
    inputArtifactRefs: [...new Set([...capsule.inputArtifactRefs, ...sources.results, ...subjectRefs])],
    challengeRefs: [...new Set([...capsule.challengeRefs, ...sources.challenges])],
  });
}

async function admitSubjectRecords(input: {
  ownerSessionId: string | null;
  store: TaskStore | null;
  capsule: DelegationCapsule;
  targetProfile: string;
  projectRootPath: string | null;
}): Promise<string[]> {
  const { capsule, ownerSessionId, store } = input;
  if (!capsule.subjectIds?.length) return [];
  if (!ownerSessionId || !store)
    throw new AppError('DELEGATION_SUBJECT_UNRESOLVED', 'subjects are investigation records of a parent session.');
  const registry = new TaskRegistry(store);
  const resolved = (
    await Promise.all(capsule.subjectIds.map((id) => resolveSubject(ownerSessionId, registry, id)))
  ).flat();
  const unresolved = resolved.filter(isUnresolvedSubject);
  if (unresolved.length)
    throw new AppError(
      'DELEGATION_SUBJECT_UNRESOLVED',
      `${unresolved.map((item) => `${item.recordId} ${item.problem}`).join('; ')}. Name current Claim, Experiment or Evidence IDs, or a Task whose evidence deliverables list them.`,
    );
  const subjects = resolved.filter((item): item is InvestigationSubject => !isUnresolvedSubject(item));
  if (isReview(capsule, input.targetProfile, input.projectRootPath)) {
    const reader = materialReader(ownerSessionId);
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
  return subjects.map((subject) => subject.entry.contentUri);
}
