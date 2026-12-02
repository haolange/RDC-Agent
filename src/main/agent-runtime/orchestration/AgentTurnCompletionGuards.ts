/**
 * AgentTurnCompletionGuards — what a running turn must settle before it may end: capture
 * restoration, completion readiness, unsettled direct Tasks, a delegated structured result,
 * a reviewed Mission plan and the approved goal's closing checks.
 */

import { AppError } from '@shared/errors/appError';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import { completionBudgetEvidence } from './CompletionBudgetEvidence';
import { replayInterventionRestorationFeedback } from './ReplayInterventionRestoration';
import type { createApprovedGoalContinuation } from './ApprovedGoalContinuation';
import type { TurnCompletionDeclaration } from './TurnCoordinator';
import type { AgentTurnRun } from './AgentTurnRunner';
import type { TurnCompletionReadinessValidator, TurnCompletionValidator } from '../agent/TurnCompletionValidator';
import type { AgentLoopConfig } from '../agent/AgentLoop';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

type ApprovedGoalContinuation = ReturnType<typeof createApprovedGoalContinuation>;
type CaptureRestorationFeedback = (declaration: TurnCompletionDeclaration | null) => Promise<string | undefined>;

/** At commit, independently recheck signed interventions and sign the entry position for a managed capture. */
export async function recordTerminalReplayRestoration(run: AgentTurnRun): Promise<void> {
  const { turnHandle } = run;
  const interventions = replayInterventionRestorationFeedback(run, turnHandle.completionDeclaration);
  if (interventions) throw new AppError('RDC_RESTORE_UNCONFIRMED', interventions);
  const control = turnHandle.captureControl;
  if (!control) return;
  const reportedFailure = acknowledgesRestoreFailure(turnHandle.completionDeclaration, run.captureRestoreFailure);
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

function acknowledgesRestoreFailure(declaration: TurnCompletionDeclaration | null, failure: string | null): boolean {
  return (
    !!failure &&
    declaration !== null &&
    declaration.disposition !== 'completed' &&
    !!declaration.result?.unresolved.length &&
    declaration.result.recoveryState.some((value) => value.includes(failure))
  );
}

/**
 * Feedback while the approved capture is not back at its signed entry position. An acknowledged
 * restore failure in a partial/blocked declaration needs no further feedback.
 */
export function createCaptureRestorationFeedback(run: AgentTurnRun): CaptureRestorationFeedback {
  const { turnHandle } = run;
  return async (declaration) => {
    const interventions = replayInterventionRestorationFeedback(run, declaration);
    if (interventions) return interventions;
    const control = turnHandle.captureControl;
    if (!control) return undefined;
    run.captureRestoreFailure = control.lastRestoreError ?? run.captureRestoreFailure;
    if (acknowledgesRestoreFailure(declaration, run.captureRestoreFailure)) return undefined;
    try {
      const status = await control.restorationStatus(turnHandle.signal);
      if (!status.restored)
        return `# Capture Restoration Required\nFrozen signed entry baseline: ${JSON.stringify({ receipt: status.receipt, original: status.original })}\nHost-observed current position: ${JSON.stringify(status.current)}\nUse rdc_probe capture_restore under the current permission mode to restore the signed entry position. If restore fails, record the actual failure and remaining recovery in turn_complete.result.recoveryState and unresolved.`;
      run.captureRestoreFailure = null;
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      run.captureRestoreFailure = /^[A-Z][A-Z0-9_]{0,127}/u.exec(message)?.[0] ?? 'RDC_RESTORE_UNCONFIRMED';
      return `# Capture Restoration Unconfirmed\n${message}\nDo not declare completed. Record ${run.captureRestoreFailure} and the actual remaining recovery in turn_complete.result.recoveryState and unresolved, then report a partial or blocked outcome.`;
    }
  };
}

/** turn_complete runs the injected readiness validator, then requires the capture to be restored. */
export function installCompletionReadinessValidator(
  run: AgentTurnRun,
  validateCompletionReadiness: TurnCompletionReadinessValidator,
  approvedGoalContinuation: ApprovedGoalContinuation,
  captureRestorationFeedback: CaptureRestorationFeedback,
): void {
  const { input, preparedRuntime, turnHandle, executionScopeId } = run;
  let lastVerifiedKey: string | null = null;
  turnHandle.validateCompletionReadiness = async (declaration) => {
    const budgetEvidence = completionBudgetEvidence(turnHandle);
    const readinessKey = JSON.stringify([
      declaration.disposition,
      declaration.evidenceRefs,
      turnHandle.policyBudget.toolCalls,
      budgetEvidence,
    ]);
    if (lastVerifiedKey !== readinessKey) {
      await validateCompletionReadiness({
        profileId: input.agentId,
        completionContract: preparedRuntime.approvedExecution?.investigation
          ? 'investigation-report'
          : preparedRuntime.effectivePlan.completionContract,
        investigationMission:
          preparedRuntime.approvedExecution?.investigation?.mission ??
          preparedRuntime.effectivePlan.investigationMission ??
          undefined,
        verificationTarget: preparedRuntime.approvedExecution?.investigation?.verificationTarget,
        investigationStartedAt: preparedRuntime.approvedExecution?.offer.approvedAt ?? turnHandle.startedAt,
        sessionId: executionScopeId,
        disposition: declaration.disposition,
        evidenceRefs: declaration.evidenceRefs,
        budgetEvidence,
      });
      lastVerifiedKey = readinessKey;
    }
    const feedback = await captureRestorationFeedback(declaration);
    if (feedback) {
      if (preparedRuntime.approvedExecution && ['partial', 'blocked'].includes(declaration.disposition)) {
        run.captureRestorationNeededForPartial = true;
      }
      throw new Error(feedback);
    }
    if (run.captureRestorationNeededForPartial && turnHandle.captureControl && !run.captureRestoreFailure) {
      run.captureRestorationNeededForPartial = false;
      // The declaration is recorded; its review states what the restored position makes possible again.
      approvedGoalContinuation.noteConditionsChanged(
        'The host now verifies the signed entry position, so work that needed it may be possible again; continue it with the existing Task, preserving its consumption and deadline.',
      );
    }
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
    approvedGoalContinuation: ApprovedGoalContinuation;
    captureRestorationFeedback: CaptureRestorationFeedback;
    missionPlanningFeedback: () => string | undefined;
    toolCallsAtEntry: number;
  },
): AgentLoopConfig['beforeTerminalResponse'] {
  const { input, preparedRuntime, turnHandle, executionScopeId } = run;
  const { approvedGoalContinuation, captureRestorationFeedback, missionPlanningFeedback, toolCallsAtEntry } = guards;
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
    if (unfinished.length) {
      const redeclare = turnHandle.completionDeclaration
        ? '\nThe previous completion declaration is no longer active; declare completion again after settling the Tasks.'
        : '';
      turnHandle.completionDeclaration = null;
      return `# Unsettled Direct Tasks\nThe current turn still owns unfinished direct Tasks: ${unfinished.map((item) => item.taskId).join(', ')}. Continue useful work within the authorized scope, or use task_update to record a concrete blocker or partial result. Settle the Tasks before ending the turn; do not reset consumption or alter the deadline.${redeclare}`;
    }
    if (capsule && !turnHandle.completionDeclaration?.result) {
      return '# Delegated Result Required\nThe delegated execution has not declared a structured result. Use turn_complete with result.summary, result.outputs (including the Task completion keys), counterevidence, unresolved, scope, sideEffects and recoveryState. Preserve the actual evidence and choose an honest partial or blocked disposition when work cannot be completed. Do not invent results, reset consumption or alter the deadline.';
    }
    const planningFeedback = missionPlanningFeedback();
    if (planningFeedback) return planningFeedback;
    const goalClosure =
      turnHandle.requiresApprovedGoalClosure &&
      !(
        input.options?.allowInformationalReply &&
        !turnHandle.completionDeclaration &&
        turnHandle.policyBudget.toolCalls === toolCallsAtEntry
      );
    if (goalClosure) {
      const incomplete = await approvedGoalContinuation.closingCheck();
      if (incomplete) return incomplete;
    }
    const restorationFeedback = await captureRestorationFeedback(turnHandle.completionDeclaration);
    if (restorationFeedback) {
      turnHandle.completionDeclaration = null;
      return `${restorationFeedback}\nThe previous completion declaration is no longer active; call turn_complete again.`;
    }
    if (!goalClosure) return undefined;
    return approvedGoalContinuation.closingCheck(() => {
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
        investigationStartedAt: preparedRuntime.approvedExecution!.offer.approvedAt,
        sessionId: executionScopeId,
        disposition: turnHandle.completionDeclaration!.disposition,
        evidenceRefs: turnHandle.completionDeclaration!.evidenceRefs,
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
