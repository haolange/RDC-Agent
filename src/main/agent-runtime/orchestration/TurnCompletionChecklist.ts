/**
 * TurnCompletionChecklist — every condition a turn_complete declaration still misses, gathered in one pass so the
 * investigator can settle them together. Each item keeps the error code its check has always reported and a stable
 * identity (check category plus object), which the closing gate uses to tell a fixed item from one left as it was.
 */

import { AppError, errorCodeOf } from '@shared/errors/appError';
import { TaskRegistry, createSessionTaskStore, getDelegatedTaskScope } from '../tasks';
import {
  describeUnresolvedEvidence,
  missingRequirementKeys,
  unresolvedEvidenceOutputs,
} from '../tasks/taskDeliverables';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import { openSignedExperiments } from '../../investigation/signedExperimentClosure';
import { declaredTaskSettlement, listActiveDelegations, listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import { completionBudgetEvidence } from './CompletionBudgetEvidence';
import { isUserRequestedPartialDelivery } from './userOverridePolicy';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { MissionCompletionError } from '../../investigation/missionCompletionContract';
import type { TurnCompletionDeclaration, TurnHandle } from './TurnCoordinator';

export interface CompletionGap {
  /** Check category plus its object, stable across declarations: `direct_task:<taskId>`, `capture_restore`. */
  id: string;
  code: ErrorCode;
  reason: string;
  fix: string;
  /** The item this one waits for: it is evaluated once that item is met, and listed so nothing is hidden. */
  pendingOn?: string;
  /** Met by correcting the turn_complete arguments rather than by more work. */
  declarationOnly?: boolean;
}

/** How a turn evaluates its domain readiness (Mission report, capture restoration) into checklist items. */
export type CompletionReadinessGaps = (
  declaration: TurnCompletionDeclaration,
  options: { preview: boolean },
) => Promise<CompletionGap[]>;

/** A declaration the completion checks refused: it carries every unmet item, the first one's code leads. */
export class CompletionChecklistError extends AppError {
  readonly gaps: readonly CompletionGap[];
  constructor(gaps: readonly CompletionGap[]) {
    super(gaps[0]!.code, renderCompletionChecklist(gaps));
    this.name = 'CompletionChecklistError';
    this.gaps = gaps;
  }
}

/** The message text without its `CODE: ` prefix, so a reason reads as a sentence next to its own code. */
export function reasonOf(error: Error): string {
  const code = errorCodeOf(error);
  return code && error.message.startsWith(`${code}:`) ? error.message.slice(code.length + 1).trim() : error.message;
}

function renderGap(gap: CompletionGap, index: number): string {
  if (gap.pendingOn) return `${index + 1}. [${gap.id}] evaluated once [${gap.pendingOn}] is met.`;
  return `${index + 1}. [${gap.id}] ${gap.code}: ${gap.reason}\n   Fix: ${gap.fix}`;
}

/** A preview item is work still to do, not a refusal, so it carries no error code. */
function renderPreviewGap(gap: CompletionGap, index: number): string {
  if (gap.pendingOn) return `${index + 1}. [${gap.id}] evaluated once [${gap.pendingOn}] is met.`;
  return `${index + 1}. [${gap.id}] ${gap.reason}\n   Fix: ${gap.fix}`;
}

/** Every unmet item with its reason and fix, in one block. */
export function renderCompletionChecklist(gaps: readonly CompletionGap[]): string {
  const unmet = gaps.filter((gap) => !gap.pendingOn).length;
  return [
    `Completion is not ready: ${unmet} item(s) unmet${unmet < gaps.length ? `, ${gaps.length - unmet} waiting on them` : ''}. Address all of them, then call turn_complete again.`,
    ...gaps.map(renderGap),
  ].join('\n');
}

/**
 * The checklist as read before any declaration, in the same item format as a refusal: work that remains, then what
 * the declaration itself must carry, such as the exact report URI and hash to cite.
 */
export function renderCompletionPreview(gaps: readonly CompletionGap[]): string {
  const work = gaps.filter((gap) => !gap.declarationOnly);
  const declaration = gaps.filter((gap) => gap.declarationOnly && !gap.pendingOn);
  const lines = work.length
    ? [
        `Closing checklist: ${work.length} item(s) remain before turn_complete(completed) can take effect.`,
        ...work.map(renderPreviewGap),
      ]
    : ['Closing checklist: no work remains; turn_complete(completed) can be declared now.'];
  if (declaration.length) lines.push('When declaring turn_complete:', ...declaration.map(renderPreviewGap));
  return lines.join('\n');
}

const REPORT_STAGES = ['checkpoint', 'report', 'binding', 'eligibility'] as const;
type ReportStage = (typeof REPORT_STAGES)[number] | 'budget_pause';

function reportStage(reason: MissionCompletionError['reason']): ReportStage {
  if (reason === 'missing_checkpoint') return 'checkpoint';
  if (reason === 'missing_report') return 'report';
  if (reason === 'report_not_bound') return 'binding';
  if (reason === 'budget_evidence') return 'budget_pause';
  return 'eligibility';
}

const REPORT_FIX: Record<ReportStage, string> = {
  checkpoint: 'Write the MissionCheckpoint with investigation_write.',
  report:
    'Write the report with investigation_write: ready for completed, draft for partial, citing its contentUri and contentHash in evidenceRefs.',
  binding: 'Cite the exact contentUri and contentHash of the current report in turn_complete.evidenceRefs.',
  eligibility: 'Bring the report to the contract the reason names, then cite its new contentUri and contentHash.',
  budget_pause:
    'Write a current Checkpoint naming the unresolved work and cite it; budget_paused needs a root limit the host observed.',
};

/**
 * The Mission report check stops at its first failing stage; for completed the later stages are listed as waiting
 * on it, because each needs the one before it to be evaluated.
 */
export function missionReadinessGaps(
  error: MissionCompletionError,
  disposition: TurnCompletionDeclaration['disposition'],
): CompletionGap[] {
  const stage = reportStage(error.reason);
  const failing: CompletionGap = {
    id: `mission_report:${stage}`,
    code: error.code,
    reason: reasonOf(error),
    fix: REPORT_FIX[stage],
    ...(stage === 'binding' ? { declarationOnly: true } : {}),
  };
  const index = REPORT_STAGES.indexOf(stage as (typeof REPORT_STAGES)[number]);
  if (disposition !== 'completed' || index < 0) return [failing];
  return [
    failing,
    ...REPORT_STAGES.slice(index + 1).map((later) => ({
      id: `mission_report:${later}`,
      code: error.code,
      reason: '',
      fix: REPORT_FIX[later],
      pendingOn: failing.id,
      ...(later === 'binding' ? { declarationOnly: true } : {}),
    })),
  ];
}

interface ChecklistInput {
  sessionId: string | null | undefined;
  turnHandle: TurnHandle | null | undefined;
  declaration: TurnCompletionDeclaration;
  /** Evaluate without recording anything: the checklist shown before a declaration. */
  preview?: boolean;
}

async function directTaskGaps({ sessionId, turnHandle }: ChecklistInput): Promise<CompletionGap[]> {
  if (!turnHandle) return [];
  const unfinished = await listUnfinishedDirectTasks({
    sessionId,
    turnId: turnHandle.turnId,
    generation: turnHandle.generation,
  });
  return unfinished.map((item) => ({
    id: `direct_task:${item.taskId}`,
    code: 'TASK_COMPLETION_DENIED',
    reason: `direct Task ${item.taskId} is not settled.`,
    fix: 'Settle it with task_update (completed, partial or blocked). While a check it needs can still run, keep it in progress and continue; mark it blocked only for a concrete reason that prevents further work, not because the result is unknown.',
  }));
}

async function requiredOutputGaps(sessionId: string, turnHandle: TurnHandle): Promise<CompletionGap[]> {
  if (!turnHandle.requiredOutputs.length) return [];
  const gaps = await new TaskRegistry(createSessionTaskStore(sessionId)).requiredOutputGaps(turnHandle.requiredOutputs);
  return gaps.map(({ key, reason }) => ({
    id: `required_output:${key}`,
    code: 'TASK_EXECUTION_REQUIREMENTS',
    reason: `the approved plan requires ${JSON.stringify(key)}: ${reason}`,
    fix: `Complete a Task whose result.outputs carries ${JSON.stringify(key)} as the plan contract describes it, or declare partial or blocked with it in result.unresolved.`,
  }));
}

function declarationShapeGaps({ turnHandle, declaration }: ChecklistInput): CompletionGap[] {
  if (!turnHandle?.requiresApprovedGoalClosure) return [];
  const gaps: CompletionGap[] = [];
  if (
    ['partial', 'blocked', 'budget_paused'].includes(declaration.disposition) &&
    (!declaration.result?.summary.trim() ||
      !declaration.result.unresolved.some((item) => item.blocker !== 'not_required'))
  ) {
    gaps.push({
      id: 'declaration:unresolved',
      code: 'TURN_COMPLETION_INVALID',
      reason: `${declaration.disposition} needs a summary and at least one unresolved item whose blocker prevents the work now.`,
      fix: 'Add result.summary and an item in result.unresolved with its blocker (capability, permission, budget, strategy or external). If nothing blocks a remaining item, continue it instead of stopping.',
      declarationOnly: true,
    });
  }
  if (declaration.disposition === 'budget_paused' && !completionBudgetEvidence(turnHandle)) {
    gaps.push({
      id: 'budget_evidence',
      code: 'TURN_COMPLETION_INVALID',
      reason: 'no current root budget limit has been observed.',
      fix: 'Continue the work; budget_paused applies only once the host reports the turn at its limit.',
    });
  }
  return gaps;
}

async function delegationGaps(sessionId: string): Promise<CompletionGap[]> {
  return (await listActiveDelegations(sessionId)).map((execution) => ({
    id: `delegation:${execution.id}`,
    code: 'TASK_COMPLETION_DENIED',
    reason: `delegated execution ${execution.id} is still active.`,
    fix: 'Join it (wait for its result) before completing the approved goal.',
  }));
}

/** A delegated child completes its owning Task: its result must carry every required output key. */
async function delegatedOutputGaps(
  sessionId: string,
  declaration: TurnCompletionDeclaration,
): Promise<CompletionGap[]> {
  const scope = getDelegatedTaskScope(sessionId);
  if (!scope || declaration.disposition !== 'completed') return [];
  const store = createSessionTaskStore(scope.ownerSessionId);
  const task = await new TaskRegistry(store).getTask(scope.rootTaskId);
  if (!task)
    return [
      {
        id: 'owning_task',
        code: 'TASK_NOT_FOUND',
        reason: 'the owning Task of this delegated execution is missing.',
        fix: 'Declare blocked with the missing Task in result.unresolved.',
      },
      {
        id: 'task_outputs',
        code: 'TURN_COMPLETION_INVALID',
        reason: '',
        fix: 'Return every required output key in result.outputs.',
        pendingOn: 'owning_task',
        declarationOnly: true,
      },
    ];
  const outputs = declaration.result?.outputs ?? {};
  const missing = missingRequirementKeys(task.completionRequirements, outputs).map((key): CompletionGap => ({
    id: `task_outputs:${key}`,
    code: 'TURN_COMPLETION_INVALID',
    reason: `result.outputs lacks the Task key ${JSON.stringify(key)}.`,
    fix: `Add ${JSON.stringify(key)} to result.outputs.`,
    declarationOnly: true,
  }));
  const check = store.unresolvedEvidenceRecords;
  const unresolved = check ? await unresolvedEvidenceOutputs(task.completionRequirements, outputs, check) : [];
  return [
    ...missing,
    ...unresolved.map((failure): CompletionGap => ({
      id: `task_outputs:${failure.key}`,
      code: 'TURN_COMPLETION_INVALID',
      reason: `the evidence deliverable ${describeUnresolvedEvidence(failure)}.`,
      fix: `Return the IDs of the current Claim, Evidence or Experiment records that support ${JSON.stringify(failure.key)}, writing the record first if it does not exist.`,
    })),
  ];
}

/**
 * A delegated child closes, in any disposition, every experiment it signed phase receipts for: it ran them and holds
 * their readings. Closing a design its parent wrote is open to it under the same experimentId.
 */
async function signedExperimentGaps(sessionId: string): Promise<CompletionGap[]> {
  const scope = getDelegatedTaskScope(sessionId);
  if (!scope) return [];
  return (await openSignedExperiments(sessionId, scope.ownerSessionId)).map(({ experimentId, status }) => ({
    id: `experiment:${experimentId}`,
    code: 'TURN_COMPLETION_INVALID',
    reason: `this execution signed phase receipts for experiment ${JSON.stringify(experimentId)}, and its record is ${status === null ? 'not written' : `still ${status}`}.`,
    fix: `Write experiment ${JSON.stringify(experimentId)} with investigation_write: recorded or rolled_back with its executionEvidence, or failed or aborted if it did not finish.`,
  }));
}

/** A checklist pass slower than this is logged with the time of each check, to locate a slow closing. */
const SLOW_CHECKLIST_MS = 1_000;

async function timed<T>(steps: string[], name: string, run: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    steps.push(`${name} ${Math.round(performance.now() - started)} ms`);
  }
}

/**
 * Every unmet completion condition for this declaration. Checks that read state run whatever the others found, so
 * one refusal names everything; a check that cannot run yet is listed as waiting on the item it needs.
 */
export async function collectCompletionGaps(input: ChecklistInput): Promise<CompletionGap[]> {
  const { sessionId, turnHandle, declaration } = input;
  const closing = turnHandle?.requiresApprovedGoalClosure === true;
  const completed = declaration.disposition === 'completed';
  const delegated = sessionId ? getDelegatedTaskScope(sessionId) : null;
  const userRequestedDelivery = closing && isUserRequestedPartialDelivery(declaration);
  const started = performance.now();
  const steps: string[] = [];
  // A partial or blocked declaration settles the turn's open Tasks itself when the turn ends.
  const gaps = declaredTaskSettlement(declaration)
    ? []
    : await timed(steps, 'direct_tasks', () => directTaskGaps(input));
  if (sessionId && !delegated && closing && completed)
    gaps.push(...(await timed(steps, 'required_outputs', () => requiredOutputGaps(sessionId, turnHandle))));
  gaps.push(...declarationShapeGaps(input));
  if (sessionId && closing && (completed || userRequestedDelivery))
    gaps.push(...(await timed(steps, 'delegations', () => delegationGaps(sessionId))));
  if (sessionId)
    gaps.push(...(await timed(steps, 'delegated_outputs', () => delegatedOutputGaps(sessionId, declaration))));
  if (sessionId && delegated)
    gaps.push(...(await timed(steps, 'signed_experiments', () => signedExperimentGaps(sessionId))));
  const readiness = turnHandle?.completionReadinessGaps;
  if (readiness)
    gaps.push(...(await timed(steps, 'readiness', () => readiness(declaration, { preview: input.preview === true }))));
  const totalMs = Math.round(performance.now() - started);
  if (totalMs >= SLOW_CHECKLIST_MS) {
    runtimeLogService.log({
      scope: 'session',
      namespace: 'agent',
      title: 'Closing checklist timing',
      summary: `${input.preview ? 'Preview' : 'Declaration check'} took ${totalMs} ms: ${steps.join(', ')}.`,
      sessionId,
    });
  }
  return gaps;
}
