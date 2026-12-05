import { AppError, errorCodeOf } from '@shared/errors/appError';
import { outstandingInterventions, rdcExecutionReceipts, receiptsForReplay } from '../../rdc/RdcExecutionReceipts';
import { assertRdcBindingOwnership, revertsIntervention, validateRdcArguments } from '../../rdc/RdcOperationPolicy';
import { RdcShellInputSchema } from '../../rdc/RdcShellInput';
import { getRdcTurnBinding } from '../../rdc/RdcTurnBindings';
import { isToolDeniedByPolicy } from '../permissions/PolicyCompiler';
import type { RdcOperationDefinition } from '../../rdc/RdcOperationCatalog';
import type { AgentMessage, AssistantMessage, ToolResultMessage } from '../core/types';
import type { TurnCompletionDeclaration } from './TurnCoordinator';
import type { AgentTurnRun } from './AgentTurnRunner';

/** Why the replay or capture does not count as restored yet: a heading, what the host observed, and the way out. */
export interface RestorationNotice {
  title: string;
  observed: string;
  next: string;
}

/** The notice as one block of text, for a tool result or a continuation instruction. */
export function renderRestorationNotice(notice: RestorationNotice): string {
  return `# ${notice.title}\n${notice.observed}\n${notice.next}`;
}

/** Only a failed call to the rollback of this exact signed change can explain leaving it applied. */
function failedRollback(
  messages: readonly AgentMessage[],
  change: ReturnType<typeof outstandingInterventions>[number],
  rollbacks: readonly RdcOperationDefinition[],
) {
  const results = new Set(
    messages
      .filter(
        (msg): msg is ToolResultMessage =>
          msg.role === 'toolResult' &&
          msg.toolName === 'shell' &&
          msg.isError === true &&
          msg.timestamp >= change.completedAt,
      )
      .map((msg) => msg.toolCallId),
  );
  if (!results.size) return undefined;
  for (const msg of messages.filter((item): item is AssistantMessage => item.role === 'assistant')) {
    for (const call of msg.content) {
      if (call.type !== 'toolCall' || call.name !== 'shell' || !results.has(call.id)) continue;
      const parsed = RdcShellInputSchema.safeParse(call.arguments.rdc);
      if (!parsed.success || !('operation' in parsed.data)) continue;
      const { operation, experimentId, args } = parsed.data;
      const tool = rollbacks.find((entry) => entry.name === operation);
      if (!tool || experimentId !== change.experimentId || args.replacement_id !== change.evidence.replacementId)
        continue;
      try {
        validateRdcArguments({ ...args, session_id: change.replaySessionId }, tool.input_schema);
        return call.id;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
      }
    }
  }
}

function acknowledged(declaration: TurnCompletionDeclaration | null, reason: string): boolean {
  return (
    declaration !== null &&
    declaration.disposition !== 'completed' &&
    !!declaration.result?.unresolved.length &&
    declaration.result.recoveryState.some((state) => state.includes(reason))
  );
}

/** Every owning execution must settle its signed changes, including a direct General turn without a capture plan. */
export function replayInterventionRestorationFeedback(
  run: AgentTurnRun,
  declaration: TurnCompletionDeclaration | null,
): RestorationNotice | undefined {
  const plan = run.turnHandle.runtimePlan ?? run.preparedRuntime.effectivePlan;
  const binding = getRdcTurnBinding(plan);
  const identity = binding?.identity;
  if (
    !identity ||
    identity.ownerSessionId !== run.executionScopeId ||
    plan.accessCeiling !== 'full' ||
    plan.excludeRdcLeaseTools
  )
    return undefined;
  try {
    const pending = outstandingInterventions(
      receiptsForReplay(rdcExecutionReceipts.list(run.executionScopeId), identity),
    );
    if (!pending.length) return undefined;
    assertRdcBindingOwnership({
      rdcBinding: binding,
      sessionId: run.executionScopeId,
      projectId: run.input.projectId ?? plan.projectId,
      turnId: run.turnHandle.turnId,
      accessCeiling: plan.accessCeiling,
      excludeRdcLeaseTools: plan.excludeRdcLeaseTools,
    });
    const catalog = binding.definitions as readonly RdcOperationDefinition[];
    const directions: string[] = [];
    const unreverted: string[] = [];
    for (const change of pending) {
      const original = catalog.find((tool) => tool.name === change.operation);
      const rollbacks =
        original &&
        catalog.filter((tool) => revertsIntervention(tool, original) && !isToolDeniedByPolicy(plan.policy, tool.name));
      if (!rollbacks?.length || isToolDeniedByPolicy(plan.policy, 'shell'))
        throw new AppError('RDC_EXECUTION_DENIED', 'There is no permitted rollback for the outstanding change.');
      const attempted = failedRollback(run.slot?.agent.messages ?? [], change, rollbacks);
      if (attempted && acknowledged(declaration, attempted)) continue;
      unreverted.push(change.evidence.replacementId);
      directions.push(
        `Revert ${change.evidence.replacementId} in experiment ${change.experimentId} with ${rollbacks.map((tool) => tool.name).join(' or ')}. ` +
          (attempted
            ? `If the failure from tool call ${attempted} still prevents recovery, record that call ID and actual failure in recoveryState and the remaining recovery in unresolved, then report partial or blocked.`
            : 'Use the same owning replay and wait for the signed rollback receipt.'),
      );
    }
    return directions.length
      ? {
          title: 'Replay Restoration Required',
          observed: `Signed replay changes are still applied: ${unreverted.join(', ')}.`,
          next: directions.join('\n'),
        }
      : undefined;
  } catch (error) {
    const code = errorCodeOf(error) ?? 'RDC_RESTORE_UNCONFIRMED';
    if (acknowledged(declaration, code)) return undefined;
    return {
      title: 'Replay Restoration Unconfirmed',
      observed: error instanceof Error ? error.message : String(error),
      next: `Record ${code} and the actual failure in recoveryState and the remaining recovery in unresolved before reporting partial or blocked.`,
    };
  }
}
