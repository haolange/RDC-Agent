import { grantDelegatedOutput } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { registerPolicyBudgetObserver } from './DelegationBudget';
import {
  bounded,
  normalizeSubagentResult,
  persistSubagentResult,
  type DelegationSourceFailure,
  type PersistedSubagentResult,
} from './SubagentResultEnvelope';
import type { SettleTaskExecutionOptions, TaskCompletionResult, TaskExecutionRecord, TaskRegistry } from '../tasks';
import type { PolicyBudgetState, SubagentResultStatus, TurnCompletionDeclaration } from './TurnCoordinator';

/** Restores child PolicyBudgetState from a settled or active TaskExecutionRecord without widening its ceilings. */
export function buildRestoredPolicyBudget(execution: TaskExecutionRecord): PolicyBudgetState {
  return {
    toolCalls: execution.budget.toolCalls,
    subagents: execution.budget.subagents,
    childDepth: execution.budget.childDepth,
    reservedSubagentSlots: 0,
    wallStartedAt: execution.budget.startedAt,
    maxToolCalls: execution.budget.maxToolCalls ?? Number.MAX_SAFE_INTEGER,
    maxSubagents: execution.budget.maxSubagents ?? Number.MAX_SAFE_INTEGER,
    maxChildDepth: execution.budget.maxChildDepth ?? Number.MAX_SAFE_INTEGER,
    maxWallTimeMs: execution.budget.deadlineAt
      ? Math.max(1, execution.budget.deadlineAt - execution.budget.startedAt)
      : Number.MAX_SAFE_INTEGER,
  };
}

/** Writes the live PolicyBudgetState counters and ceilings onto a durable Task execution. */
export async function syncExecutionBudgetSnapshot(
  registry: TaskRegistry,
  executionId: string,
  expectedGeneration: number,
  budget: PolicyBudgetState,
): Promise<void> {
  await registry.updateExecutionBudget(executionId, {
    expectedGeneration,
    toolCalls: budget.toolCalls,
    subagents: budget.subagents,
    childDepth: budget.childDepth,
    maxToolCalls: budget.maxToolCalls,
    maxSubagents: budget.maxSubagents,
    maxChildDepth: budget.maxChildDepth,
    deadlineAt: budget.wallStartedAt + budget.maxWallTimeMs,
  });
}

/** Subscribes a durable execution ledger to flush every reserved budget increment before tool execution. */
export function attachExecutionBudgetObserver(
  registry: TaskRegistry,
  executionId: string,
  expectedGeneration: number,
  budget: PolicyBudgetState,
): () => void {
  return registerPolicyBudgetObserver(budget, (snapshot) =>
    syncExecutionBudgetSnapshot(registry, executionId, expectedGeneration, snapshot),
  );
}

/** Persists a subagent outcome artifact and builds its normalized TaskCompletionResult envelope. */
export function persistAndNormalizeSubagentOutcome(input: {
  ownerSessionId?: string | null;
  originSessionId?: string | null;
  artifactOwnerId: string;
  payload: unknown;
  outcome: {
    text: string;
    status: SubagentResultStatus;
    completionDeclaration?: TurnCompletionDeclaration | null;
    sourceFailure?: DelegationSourceFailure;
  };
  persistResult?: (sessionId: string, executionId: string, value: unknown) => PersistedSubagentResult;
  failureSummary?: string;
}): { envelope: TaskCompletionResult; resultArtifact?: PersistedSubagentResult } {
  const persist = input.persistResult ?? persistSubagentResult;
  let resultArtifact: PersistedSubagentResult | undefined;
  let persistError: string | undefined;
  if (input.ownerSessionId) {
    try {
      resultArtifact = persist(input.ownerSessionId, input.artifactOwnerId, input.payload);
      if (input.originSessionId && input.originSessionId !== input.ownerSessionId) {
        grantDelegatedOutput(input.originSessionId, resultArtifact.uri, resultArtifact.hash);
      }
    } catch (error) {
      persistError = error instanceof Error ? error.message : String(error);
    }
  }
  const envelope: TaskCompletionResult = persistError
    ? {
        disposition: 'blocked',
        summary: input.failureSummary ?? 'Subagent result persistence failed.',
        outputs: {},
        error: bounded(persistError, 2_000),
        missingRequirements: ['Durable result artifact'],
      }
    : normalizeSubagentResult(
        input.outcome.text,
        input.outcome.status,
        input.outcome.completionDeclaration,
        resultArtifact,
        input.outcome.sourceFailure,
      );
  return { envelope, resultArtifact };
}

/** Settles an unsettled Task execution after subagent completion, falling back to a failed blocked record on error. */
export async function settleSubagentTaskExecution(input: {
  registry: TaskRegistry;
  execution: TaskExecutionRecord;
  outcomeStatus: SubagentResultStatus;
  envelope: TaskCompletionResult;
  finalPolicyBudget?: PolicyBudgetState;
  resultArtifact?: PersistedSubagentResult;
  rethrowOnError?: boolean;
  contractFailureSummary?: string;
}): Promise<TaskCompletionResult> {
  const { registry, execution } = input;
  const canSettle = (status: TaskExecutionRecord['status'] | undefined) =>
    status === 'queued' || status === 'running' || status === 'waiting';
  try {
    const current = await registry.getExecution(execution.id);
    if (!current || !canSettle(current.status)) return input.envelope;
    if (input.finalPolicyBudget) {
      await syncExecutionBudgetSnapshot(registry, execution.id, execution.generation, input.finalPolicyBudget);
    }
    const nextStatus: SettleTaskExecutionOptions['status'] =
      input.outcomeStatus === 'failed' ? 'failed' : input.envelope.disposition;
    try {
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: nextStatus,
        result: input.envelope,
      });
      return input.envelope;
    } catch (error) {
      if (nextStatus !== 'completed') throw error;
      // The child finished; what keeps the Task from completing (an open Challenge, unfinished child Tasks) is the
      // parent's to resolve. Settle it partial with that reason and keep the outputs, instead of losing them.
      const reason = error instanceof Error ? error.message : String(error);
      const partial: TaskCompletionResult = {
        ...input.envelope,
        disposition: 'partial',
        summary: `${input.envelope.summary}\nSettled partial by the runtime: ${bounded(reason, 1_000)}`,
        missingRequirements: [...(input.envelope.missingRequirements ?? []), bounded(reason, 1_000)],
      };
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'partial',
        result: partial,
      });
      return partial;
    }
  } catch (error) {
    const current = await registry.getExecution(execution.id);
    const message = error instanceof Error ? error.message : String(error);
    const fallback: TaskCompletionResult = {
      disposition: 'blocked',
      summary: input.contractFailureSummary ?? `Subagent Task settlement failed: ${message}`,
      outputs: {},
      resultRef: input.resultArtifact?.uri ?? input.envelope.resultRef,
      resultHash: input.resultArtifact?.hash ?? input.envelope.resultHash,
      error: bounded(message, 2_000),
      ...(input.envelope.missingRequirements ? { missingRequirements: input.envelope.missingRequirements } : {}),
    };
    if (current && canSettle(current.status)) {
      await registry.settleExecution(execution.id, {
        expectedGeneration: execution.generation,
        status: 'failed',
        result: fallback,
      });
    }
    if (input.rethrowOnError) throw error;
    return fallback;
  }
}
