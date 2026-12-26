/**
 * AgentTurnCompletionGuards — what a running turn must settle before it may end: capture
 * restoration, completion readiness, unsettled direct Tasks, a delegated structured result,
 * a reviewed Mission plan and the approved goal's closing checks.
 */

import { AppError } from '@shared/errors/appError';
import { extractErrorCodeFromError } from '@shared/utils/errorCodeToken';
import { ownsReplayLifecycle } from '@shared/types/agentManifest';
import { isToolDeniedByPolicy, resolvePolicyApprovalFloor } from '../permissions/PolicyCompiler';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { TaskRegistry, createSessionTaskStore } from '../tasks';
import { isMissionCompletionError } from '../../investigation/missionCompletionContract';
import { TURN_COMPLETION_SHAPE } from './turnCompletionContract';
import { captureRestoreExitFor, type CaptureRestoreFailureEntry } from './ApprovedCaptureController';
import { declaredTaskSettlement, listActiveDelegations, listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import { completionBudgetEvidence } from './CompletionBudgetEvidence';
import {
  renderRestorationNotice,
  replayInterventionRestorationFeedback,
  type RestorationNotice,
} from './ReplayInterventionRestoration';
import { missionReadinessGaps, type CompletionGap } from './TurnCompletionChecklist';
import type { ClosingReviewGate } from './ClosingReviewGate';
import type { TurnCompletionDeclaration } from './TurnCoordinator';
import type { AgentTurnRun } from './AgentTurnRunner';
import type { TurnCompletionReadinessValidator, TurnCompletionValidator } from '../agent/TurnCompletionValidator';
import type { AgentLoopConfig } from '../agent/AgentLoop';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

/** The approved goal's closing check before a reply ends the turn; `validate` runs the final domain contract. */
type ApprovedGoalClosingCheck = (validate?: () => unknown) => Promise<string | undefined>;
type CaptureRestorationFeedback = (
  declaration: TurnCompletionDeclaration | null,
  /** `restore`: the call may move the capture back to its signed entry itself (a recorded turn_complete). */
  options?: { restore?: boolean },
) => Promise<RestorationNotice | undefined>;

/** At commit, independently recheck signed interventions and sign the entry position for a managed capture. */
export async function recordTerminalReplayRestoration(run: AgentTurnRun): Promise<void> {
  const { turnHandle } = run;
  const interventions = replayInterventionRestorationFeedback(run, turnHandle.completionDeclaration);
  if (interventions) throw new AppError('RDC_RESTORE_UNCONFIRMED', renderRestorationNotice(interventions));
  const control = turnHandle.captureControl;
  if (!control) return;
  // A turn paused for the user ends without a declaration; an unrestored entry stays unresolved for Capture to recover.
  const reportedFailure =
    turnHandle.closingReview?.pausedForUser === true ||
    Boolean(turnHandle.completionDeclaration?.captureRestoreFailures?.length);
  let restored: boolean;
  try {
    restored = await control.recordTerminalRestoration(turnHandle.signal);
  } catch (error) {
    if (!reportedFailure) throw error;
    return;
  }
  if (!restored && !reportedFailure)
    throw new AppError('RDC_RESTORE_UNCONFIRMED', 'the original capture position has no verified terminal receipt.');
}

function formatObservedRestoreEntries(entries: readonly CaptureRestoreFailureEntry[]): string {
  return entries
    .map((entry) => `${entry.source === 'restore' ? 'restore' : 'status query'} → ${entry.code} (exit: ${entry.exit})`)
    .join('; ');
}

const UNRECEIPTED_ENTRY = 'Checked: the signed entry position has no verified terminal receipt.';

function restorationEntriesNotice(
  entries: readonly CaptureRestoreFailureEntry[],
  declaration: TurnCompletionDeclaration | null,
): RestorationNotice | undefined {
  const hasUnliftable = entries.some((entry) => entry.exit !== 'agent-recover');
  const observed = `${UNRECEIPTED_ENTRY}\nHost-observed: ${formatObservedRestoreEntries(entries)}.`;
  if (hasUnliftable) {
    if (
      declaration !== null &&
      (declaration.disposition === 'partial' || declaration.disposition === 'blocked') &&
      Boolean(declaration.result?.unresolved.length)
    ) {
      declaration.captureRestoreFailures = entries.map((entry) => ({ ...entry }));
      return undefined;
    }
    return {
      title: 'Capture Restoration Unconfirmed',
      observed,
      next: 'These cannot be lifted inside this turn. Declare blocked or partial with result.unresolved listing the remaining recovery; the host records these codes in the receipt. Do not declare completed.',
    };
  }
  return {
    title: 'Capture Restoration Required',
    observed,
    next: 'These can be lifted inside this turn. Resolve the blocking condition (recover quarantined replay, join active children, close open experiments, or revert active replacements) and run rdc_probe capture_restore before declaring turn_complete.',
  };
}

/**
 * Whether the host may move the capture back to its entry on the turn's behalf: the same lifecycle step the owning
 * General runs with rdc_probe capture_restore (low risk, verified against the signed entry), so it needs that Agent's
 * ownership and a policy that neither denies nor asks about it.
 */
function hostMayRestoreCapture(run: AgentTurnRun): boolean {
  const plan = run.turnHandle.runtimePlan;
  if (!plan || !ownsReplayLifecycle({ agentId: run.input.agentId, accessCeiling: plan.accessCeiling })) return false;
  return ['rdc_probe', 'capture_restore'].every(
    (name) =>
      !isToolDeniedByPolicy(plan.policy, name) && resolvePolicyApprovalFloor(plan.policy, name, 'mutation') === 'none',
  );
}

/** Restore the signed entry through the controller and verify it; a failed step is recorded by the controller. */
async function restoreAtDeclaration(
  turnHandle: AgentTurnRun['turnHandle'],
  control: NonNullable<AgentTurnRun['turnHandle']['captureControl']>,
): Promise<'restored' | 'failed' | 'unconfirmed'> {
  try {
    await control.restore(turnHandle.signal);
  } catch {
    return 'failed';
  }
  return (await control.restorationStatus(turnHandle.signal)).restored ? 'restored' : 'unconfirmed';
}

/**
 * Why the approved capture does not count as back at its signed entry position yet, or undefined when it does.
 * Unliftable restore blocks let a partial/blocked declaration with unresolved work settle at once with host-recorded
 * codes, which this records on the declaration.
 */
export function createCaptureRestorationFeedback(run: AgentTurnRun): CaptureRestorationFeedback {
  const { turnHandle } = run;
  return async (declaration, options) => {
    const interventions = replayInterventionRestorationFeedback(run, declaration);
    if (interventions) return interventions;
    const control = turnHandle.captureControl;
    if (!control) return undefined;
    try {
      const status = await control.restorationStatus(turnHandle.signal);
      const entries = control.restorationFailures();
      if (entries.length) return restorationEntriesNotice(entries, declaration);
      if (!status.restored && options?.restore && hostMayRestoreCapture(run)) {
        const outcome = await restoreAtDeclaration(turnHandle, control);
        if (outcome === 'restored') {
          turnHandle.noteCompletionAction(
            'The host restored the capture to its signed entry position (the step rdc_probe capture_restore runs) and verified it.',
          );
          if (declaration) delete declaration.captureRestoreFailures;
          return undefined;
        }
        if (outcome === 'failed') return restorationEntriesNotice(control.restorationFailures(), declaration);
      }
      if (!status.restored)
        return {
          title: 'Capture Restoration Required',
          observed: `${UNRECEIPTED_ENTRY}\nFrozen signed entry baseline: ${JSON.stringify({ receipt: status.receipt, original: status.original })}\nHost-observed current position: ${JSON.stringify(status.current)}`,
          next: 'Use rdc_probe capture_restore under the current permission mode to restore the signed entry position before declaring turn_complete.',
        };
      if (declaration) delete declaration.captureRestoreFailures;
      return undefined;
    } catch (error) {
      const entries = control.restorationFailures();
      if (!entries.some((entry) => entry.source === 'status')) {
        const code = extractErrorCodeFromError(error) ?? 'RDC_RESTORE_UNCONFIRMED';
        entries.push({ source: 'status', code, exit: captureRestoreExitFor(code) });
      }
      return restorationEntriesNotice(entries, declaration);
    }
  };
}

function restorationGap(notice: RestorationNotice): CompletionGap {
  return {
    id: 'capture_restore',
    code: 'RDC_RESTORE_UNCONFIRMED',
    reason: `${notice.title}. ${notice.observed}`,
    fix: notice.next,
  };
}

/**
 * The Mission report readiness for one declaration. With preview and only the report binding missing, the check runs
 * once more citing the current report, so the checklist still says whether that report qualifies.
 */
async function missionGaps(
  check: (declaration: TurnCompletionDeclaration) => Promise<void>,
  declaration: TurnCompletionDeclaration,
  preview: boolean,
): Promise<CompletionGap[]> {
  try {
    await check(declaration);
    return [];
  } catch (error) {
    if (!isMissionCompletionError(error)) throw error;
    const reportRefs = error.reason === 'report_not_bound' ? error.details?.reportRefs : undefined;
    if (!preview || !Array.isArray(reportRefs) || !reportRefs.length)
      return missionReadinessGaps(error, declaration.disposition);
    const binding = missionReadinessGaps(error, declaration.disposition)[0]!;
    const cited = { ...declaration, evidenceRefs: reportRefs as TurnCompletionDeclaration['evidenceRefs'] };
    return [binding, ...(await missionGaps(check, cited, false))];
  }
}

/**
 * turn_complete reads the domain readiness as checklist items: the injected Mission readiness, then capture
 * restoration. Preview evaluates a copy and records nothing: no restore codes on the declaration, no cached result.
 */
export function installCompletionReadinessGaps(
  run: AgentTurnRun,
  validateCompletionReadiness: TurnCompletionReadinessValidator,
  closingReview: ClosingReviewGate | null,
  captureRestorationFeedback: CaptureRestorationFeedback,
): void {
  const { input, preparedRuntime, turnHandle, executionScopeId } = run;
  let lastVerifiedKey: string | null = null;
  const missionReadiness = async (declaration: TurnCompletionDeclaration) =>
    validateCompletionReadiness({
      profileId: input.agentId,
      completionContract: preparedRuntime.approvedExecution?.investigation
        ? 'investigation-report'
        : preparedRuntime.effectivePlan.completionContract,
      investigationMission:
        preparedRuntime.approvedExecution?.investigation?.mission ??
        preparedRuntime.effectivePlan.investigationMission ??
        undefined,
      verificationTarget: preparedRuntime.approvedExecution?.investigation?.verificationTarget,
      deliverables: preparedRuntime.approvedExecution?.investigation?.deliverables,
      independentReviewProfileId: preparedRuntime.approvedExecution?.investigation?.independentReview.profileId,
      investigationStartedAt: preparedRuntime.approvedExecution?.offer.approvedAt ?? turnHandle.startedAt,
      sessionId: executionScopeId,
      disposition: declaration.disposition,
      evidenceRefs: declaration.evidenceRefs,
      userOverride: declaration.userOverride,
      budgetEvidence: completionBudgetEvidence(turnHandle),
    });
  turnHandle.completionReadinessGaps = async (declared, { preview }) => {
    const declaration = preview ? structuredClone(declared) : declared;
    const readinessKey = JSON.stringify([
      declaration.disposition,
      declaration.evidenceRefs,
      declaration.userOverride?.userMessageId,
      declaration.userOverride?.waivedChecks,
      turnHandle.policyBudget.toolCalls,
      completionBudgetEvidence(turnHandle),
    ]);
    const gaps =
      !preview && lastVerifiedKey === readinessKey ? [] : await missionGaps(missionReadiness, declaration, preview);
    if (!preview && !gaps.length) lastVerifiedKey = readinessKey;
    const notice = await captureRestorationFeedback(declaration, { restore: !preview });
    if (notice) {
      if (!preview && preparedRuntime.approvedExecution && ['partial', 'blocked'].includes(declaration.disposition))
        run.captureRestorationNeededForPartial = true;
      return [...gaps, restorationGap(notice)];
    }
    if (
      !preview &&
      run.captureRestorationNeededForPartial &&
      turnHandle.captureControl &&
      !turnHandle.captureControl.restorationBlock
    ) {
      run.captureRestorationNeededForPartial = false;
      // The host now verifies the signed entry position, so the same work earns one fresh closing review.
      closingReview?.noteConditionsChanged();
    }
    return gaps;
  };
}

/**
 * What must hold before an approved execution's turn may end: a declaration that is in effect and still describes the
 * work, no pending closing-review action, no active delegated execution, every required output filled, and the final
 * domain contract. Feedback keeps the same turn working; it never resets consumption or alters the requirement.
 */
export function createApprovedGoalClosingCheck(
  run: AgentTurnRun,
  closingReview: ClosingReviewGate | null,
  registry = new TaskRegistry(createSessionTaskStore(run.executionScopeId)),
): ApprovedGoalClosingCheck {
  const { turnHandle, executionScopeId } = run;
  const incompleteApprovedWork = async (): Promise<string | undefined> => {
    if (!turnHandle.requiredOutputs.length) return undefined;
    const gaps = await registry.requiredOutputGaps(turnHandle.requiredOutputs);
    if (!gaps.length) return undefined;
    return gaps.map(({ key, reason }) => `The approved plan requires ${JSON.stringify(key)}: ${reason}`).join('\n');
  };
  const reviewObligation = async (): Promise<string | undefined> => {
    if (!closingReview) return undefined;
    const declared = turnHandle.completionDeclaration;
    if (declared && closingReview.reviews(declared.disposition) && !(await closingReview.acceptedIsCurrent())) {
      turnHandle.completionDeclaration = null;
      return '# Closing Review Required\nThe work changed after the closing review accepted the declaration, so it no longer describes the result. Call turn_complete again before the final reply; unchanged facts reuse the earlier verdict.';
    }
    return declared ? undefined : closingReview.pendingObligation();
  };
  return async (validate) => {
    if (turnHandle.isAborted || turnHandle.pendingHandoff) return undefined;
    if (closingReview?.pausedForUser && !turnHandle.completionDeclaration) {
      const active = await listActiveDelegations(executionScopeId);
      return active.length
        ? `# Incomplete Approved Obligation\nActive delegated executions must be joined before the final reply: ${active.map((item) => item.id).join(', ')}.`
        : undefined;
    }
    if (!validate) {
      const obligation = await reviewObligation();
      if (obligation) return obligation;
    }
    const disposition = turnHandle.completionDeclaration?.disposition;
    if (disposition && disposition !== 'completed') {
      if ((disposition !== 'partial' && disposition !== 'budget_paused') || !validate) return undefined;
      try {
        await validate();
        return undefined;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'MISSION_COMPLETION_DENIED') throw error;
        turnHandle.completionDeclaration = null;
        return `# Incomplete Approved Obligation\n${error.message}\nAddress the gap and call turn_complete again within the current budget.`;
      }
    }
    const active = await listActiveDelegations(executionScopeId);
    let gap = active.length
      ? `Active delegated executions must be joined before completion: ${active.map((item) => item.id).join(', ')}.`
      : await incompleteApprovedWork();
    if (!gap && !turnHandle.completionDeclaration) {
      gap =
        'Declare the approved goal disposition using turn_complete, including the concrete remaining work and reason for a partial or blocked result.';
    }
    if (!gap && validate) {
      try {
        await validate();
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'MISSION_COMPLETION_DENIED') throw error;
        gap = error.message;
      }
    }
    if (!gap) return undefined;
    const invalidatedCompletion = turnHandle.completionDeclaration?.disposition === 'completed';
    if (invalidatedCompletion) turnHandle.completionDeclaration = null;
    const redeclare = invalidatedCompletion
      ? '\nThe previous completed declaration is no longer active. After addressing the gap, call turn_complete again before the final response.'
      : '';
    return `# Incomplete Approved Obligation\n${gap}${redeclare}\nContinue useful work within the approved scope, or declare an accurate blocked/partial disposition when further work cannot proceed. Do not reset consumption or alter the approved requirement.`;
  };
}

/** A Mission planning turn must end with a reviewed plan (or a completed declaration). */
export function createMissionPlanningFeedback(
  run: AgentTurnRun,
  effectivePlan: EffectiveRuntimePlan,
): () => string | undefined {
  const { turnHandle, preparedRuntime } = run;
  return () => {
    const plan = turnHandle.runtimePlan ?? effectivePlan;
    if (
      !plan.investigationMission ||
      !plan.profileHandoffs.some((handoff) => handoff.surface === 'plan-gate') ||
      preparedRuntime.approvedExecution ||
      turnHandle.approvedPlan ||
      turnHandle.completionDeclaration?.disposition === 'completed' ||
      turnHandle.completionDeclaration?.disposition === 'partial' ||
      turnHandle.completionDeclaration?.disposition === 'blocked'
    )
      return undefined;
    return '# Mission Plan Required\nSubmit a plan with plan_artifact for user review, or use ask_user when clarification is needed before planning.';
  };
}

/**
 * The guard the loop consults before accepting a terminal response in a session turn: it returns
 * feedback that keeps the turn running until its obligations are settled.
 */
export function createTerminalResponseGuard(
  run: AgentTurnRun,
  guards: {
    validateCompletion: TurnCompletionValidator;
    closingCheck: ApprovedGoalClosingCheck;
    captureRestorationFeedback: CaptureRestorationFeedback;
    missionPlanningFeedback: () => string | undefined;
    toolCallsAtEntry: number;
  },
): AgentLoopConfig['beforeTerminalResponse'] {
  const { input, preparedRuntime, turnHandle, executionScopeId } = run;
  const { closingCheck, captureRestorationFeedback, missionPlanningFeedback, toolCallsAtEntry } = guards;
  const capsule = preparedRuntime.effectivePlan.delegationCapsule;
  if (!input.sessionId) return undefined;
  const sessionId = input.sessionId;
  return async (message) => {
    if (turnHandle.isAborted) return undefined;
    const unfinished = await listUnfinishedDirectTasks({
      sessionId,
      turnId: turnHandle.turnId,
      generation: turnHandle.generation,
    });
    if (unfinished.length && !declaredTaskSettlement(turnHandle.completionDeclaration)) {
      const redeclare = turnHandle.completionDeclaration
        ? '\nThe previous completion declaration is no longer active; declare completion again after settling the Tasks.'
        : '';
      turnHandle.completionDeclaration = null;
      return `# Unsettled Direct Tasks\nThe current turn still owns unfinished direct Tasks: ${unfinished.map((item) => item.taskId).join(', ')}. Continue useful work within the authorized scope, or use task_update to record a concrete blocker or partial result. Settle the Tasks before ending the turn; do not reset consumption or alter the deadline.${redeclare}`;
    }
    if (capsule && !turnHandle.completionDeclaration?.result) {
      return `# Delegated Result Required\nThe delegated execution has not declared a structured result. Call turn_complete. ${TURN_COMPLETION_SHAPE} Include the Task completion keys in result.outputs. Preserve the actual evidence and choose an honest partial or blocked disposition when work cannot be completed. Do not invent results, reset consumption or alter the deadline.`;
    }
    const planningFeedback = missionPlanningFeedback();
    if (planningFeedback) return planningFeedback;
    if (
      preparedRuntime.intelligentUi === 'required' &&
      preparedRuntime.activeToolDefinitions.some((tool) => tool.name === 'present_ui')
    ) {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      if (!containsAnswerSurface(text, turnHandle.answerSurfaces))
        return '# Interactive answer required\nUse present_ui for a useful part of your answer. Include the successful [Interface] link on its own paragraph outside code, with a concise answer. Use the actual result, choices, or a worked example. Do not fabricate evidence. Keep all completion obligations.';
    }
    const goalClosure =
      turnHandle.requiresApprovedGoalClosure &&
      !(
        input.options?.allowInformationalReply &&
        !turnHandle.completionDeclaration &&
        turnHandle.policyBudget.toolCalls === toolCallsAtEntry
      );
    if (goalClosure) {
      const incomplete = await closingCheck();
      if (incomplete) return incomplete;
    }
    const restorationFeedback = turnHandle.closingReview?.pausedForUser
      ? undefined
      : await captureRestorationFeedback(turnHandle.completionDeclaration);
    if (restorationFeedback) {
      turnHandle.completionDeclaration = null;
      return `${renderRestorationNotice(restorationFeedback)}\nThe previous completion declaration is no longer active; call turn_complete again.`;
    }
    if (!goalClosure) return undefined;
    return closingCheck(() => {
      if (preparedRuntime.approvedExecution)
        assertApprovedExecutionCurrent(executionScopeId, input.agentId, preparedRuntime.approvedExecution.offer);
      const mission = preparedRuntime.approvedExecution?.investigation?.mission;
      if (
        !mission ||
        !['completed', 'partial', 'budget_paused'].includes(turnHandle.completionDeclaration?.disposition ?? '')
      )
        return;
      return guards.validateCompletion({
        profileId: input.agentId,
        completionContract: 'investigation-report',
        investigationMission: mission,
        verificationTarget: preparedRuntime.approvedExecution?.investigation?.verificationTarget,
        deliverables: preparedRuntime.approvedExecution?.investigation?.deliverables,
        independentReviewProfileId: preparedRuntime.approvedExecution?.investigation?.independentReview.profileId,
        investigationStartedAt: preparedRuntime.approvedExecution!.offer.approvedAt,
        sessionId: executionScopeId,
        disposition: turnHandle.completionDeclaration!.disposition,
        evidenceRefs: turnHandle.completionDeclaration!.evidenceRefs,
        userOverride: turnHandle.completionDeclaration!.userOverride,
        budgetEvidence: completionBudgetEvidence(turnHandle),
        finalAnswerText: message.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('')
          .trim(),
      });
    });
  };
}

export function containsAnswerSurface(text: string, links: ReadonlySet<string>) {
  const paragraphs = text
    .replace(/\r/g, '')
    .replace(/^(?:```|~~~)[\s\S]*?(?:^(?:```|~~~)|$(?![\s\S]))/gm, '')
    .split(/\n[ \t]*\n/u);
  return paragraphs.some((p) => {
    const match = /^\[Interface\]\(([^\s)]+)\)$/u.exec(p.trim());
    return Boolean(match && links.has(match[1]!));
  });
}
