import { createHash } from 'node:crypto';
import { generateEventId } from '@shared/utils/id';
import { DELEGATION_CAPSULE_JSON_SCHEMA } from '@shared/types/delegationCapsule';
import { AppError } from '@shared/errors/appError';
import { delegationCapsuleArtifactRefs } from '../prompt/DelegationCapsuleCompiler';
import {
  TaskRegistry,
  createSessionTaskStore,
  registerTaskExecutionCancellationOwner,
  type TaskCompletionResult,
  type TaskExecutionRecord,
  getDelegatedTaskScope,
} from '../tasks';
import { parseDelegationCapsule } from './delegationCapsule';
import { admitDelegationSubjects, delegationAdmissionNotes } from './DelegationMaterials';
import { projectSubagentResult } from './SubagentResultEnvelope';
import { bindTaskRootBudget } from './TaskRootBudget';
import {
  attachExecutionBudgetObserver,
  buildRestoredPolicyBudget,
  persistAndNormalizeSubagentOutcome,
  settleSubagentTaskExecution,
} from './TaskSubagentExecution';
import type { DelegationCapsule } from './delegationCapsule';
import type { TurnHandle } from './TurnCoordinator';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { BackgroundSubagentStart } from './BackgroundSubagentService';
import type { AgentTool } from '../agent/AgentTool';
import type { AgentRole } from '@shared/types/agent';
import type { SubagentRunner } from './SubagentRunner';

/**
 * SubagentTool — the `subagent` tool: validates a Delegation Capsule, enforces the frozen delegate
 * set, Task scope and budgets, and dispatches the child in wait or background mode.
 */

/** What the subagent tool needs from its runner. */
export interface SubagentToolHost {
  readonly activeTurns: ActiveTurnLookup;
  runSubagent: SubagentRunner['runSubagent'];
  startBackground?: (input: BackgroundSubagentStart) => Promise<TaskExecutionRecord>;
}

/** The most outputs of a stopped child listed to its parent; earlier ones are counted. */
const WRITTEN_BEFORE_STOP_LIMIT = 64;

/**
 * The parent's view of a delegated run: the projected result, any material the grant left out, and for a run that did
 * not complete, what the child had already written, so the next delegation can build on it instead of redoing it.
 */
function subagentResultText(
  envelope: TaskCompletionResult,
  result: { status: string; notGranted?: string[]; childOutputs?: string[] },
  capsule: DelegationCapsule,
): string {
  const admitted = delegationAdmissionNotes(capsule);
  const notGranted = result.notGranted ?? [];
  const written = result.status === 'complete' ? [] : (result.childOutputs ?? []);
  const latest = written.slice(-WRITTEN_BEFORE_STOP_LIMIT);
  return JSON.stringify({
    ...projectSubagentResult(envelope),
    ...(admitted.length ? { admitted } : {}),
    ...(notGranted.length ? { notGranted } : {}),
    ...(latest.length ? { writtenBeforeStop: latest } : {}),
    ...(written.length > latest.length ? { writtenBeforeStopEarlier: written.length - latest.length } : {}),
  });
}

/**
 * Settles the Task a waited delegation ran for and returns what it was settled with: the runtime may have turned a
 * completed result partial, and the parent is told that, not what the child claimed.
 */
async function settleWaitedExecution(
  execution: TaskExecutionRecord | undefined,
  ownerSessionId: string | null,
  result: Awaited<ReturnType<SubagentToolHost['runSubagent']>>,
  produced: TaskCompletionResult,
  resultArtifact: Parameters<typeof settleSubagentTaskExecution>[0]['resultArtifact'],
): Promise<TaskCompletionResult> {
  if (!execution || !ownerSessionId) return produced;
  return settleSubagentTaskExecution({
    registry: new TaskRegistry(createSessionTaskStore(ownerSessionId)),
    execution,
    outcomeStatus: result.status,
    envelope: produced,
    finalPolicyBudget: result.policyBudget,
    resultArtifact,
    rethrowOnError: true,
  });
}

/** A delegation failed when the child did not complete, or completed work the Task could not take as completed. */
const delegationFailed = (result: { status: string }, produced: TaskCompletionResult, settled: TaskCompletionResult) =>
  result.status !== 'complete' || settled.disposition !== produced.disposition;

/** A refused delegation target, with the Agents this turn can delegate to instead. */
const delegateDeniedText = (target: string, parent: string, delegates: readonly string[]) =>
  `${target} is not an Agent this turn may delegate to. It may delegate to: ${[parent, ...delegates.filter((id) => id !== parent)].join(', ')}. Work that needs another Agent goes to one of these, or into the plan for the phase that has that Agent.`;

const backgroundStartedText = (executionId: string, capsule: DelegationCapsule) =>
  [`Background subagent started: ${executionId}`, ...delegationAdmissionNotes(capsule)].join('\n');

/** A refused delegation reference keeps its own code, so the parent can tell a correctable source from a child failure. */
function delegationErrorCode(
  result: { status: string; sourceFailure?: { code: string } },
  envelopeError: string | undefined,
): string | undefined {
  if (envelopeError === 'POLICY_LIMIT_EXCEEDED: maxWallTimeMs') return 'POLICY_LIMIT_EXCEEDED';
  if (result.status === 'cancelled') return 'SUBAGENT_CANCELLED';
  if (result.status === 'failed') return result.sourceFailure?.code ?? 'SUBAGENT_FAILED';
  return undefined;
}

/** A nested delegation may own only a descendant of the Task its own execution belongs to. */
async function assertDescendantTask(ownerSessionId: string, rootTaskId: string, taskId: string): Promise<void> {
  const tasks = await new TaskRegistry(createSessionTaskStore(ownerSessionId)).listTasks();
  let current = tasks.find((item) => item.id === taskId);
  while (current?.parentTaskId) {
    if (current.parentTaskId === rootTaskId) return;
    const parentId = current.parentTaskId;
    current = tasks.find((item) => item.id === parentId);
  }
  throw new AppError('TASK_SCOPE_DENIED', 'nested delegation must target a descendant of the owning Task.');
}

export function createSubagentTools(
  host: SubagentToolHost,
  parentAgentId: AgentRole,
  sessionId?: string | null,
  turnHandle?: TurnHandle | null,
): AgentTool[] {
  const { activeTurns, startBackground } = host;
  const capturedTurn = turnHandle ?? activeTurns.getActiveTurn(sessionId);
  const runSubagentTool: AgentTool<
    Record<string, unknown>,
    { subagentId: string; profile: string; status: string; executionId?: string; generation?: number }
  > = {
    name: 'subagent',
    label: 'Subagent',
    description:
      'Delegate a structured Delegation Capsule to an isolated sub-agent. Include the goal, scope, evidence, challenges, required methods, output and stopping conditions. Set profile to the required Agent ID: naming an Agent in task text does not select it, and omitting profile selects the caller. A Task with a required profile must use that exact profile. Name the records it is about in subjectIds; inputArtifactRefs grants raw artifacts no record references. An ID in prose is not a grant. mode=wait waits; mode=background requires taskId. Capability requests do not grant authority. The selected Agent supplies its own model and reasoning configuration.',
    parameters: {
      ...DELEGATION_CAPSULE_JSON_SCHEMA,
      properties: {
        ...DELEGATION_CAPSULE_JSON_SCHEMA.properties,
        taskId: {
          type: 'string',
          description:
            'Optional logical Task to own this execution. For the same Task across delegations or evidence follow-up, pass its existing taskId each time; repeating a role or goal does not bind executions. In either wait or background mode, leave it unclaimed: do not start a direct execution with task_update(in_progress) first. Settle an existing execution before dispatching another.',
        },
        parentExecutionId: { type: 'string', description: 'Optional parent Task execution.' },
        mode: {
          type: 'string',
          enum: ['wait', 'background'],
          description: 'Wait for the result or return a durable execution id immediately.',
        },
      },
    } as unknown as AgentTool['parameters'],
    permissionHint: 'readonly',
    spec: {
      isReadOnly: true,
      concurrency: 'orchestration-parallel',
      dispatchesSubagent: true,
      isDestructive: false,
      sideEffect: 'session',
      category: 'task',
      requiresApproval: false,
    },
    async execute(toolCallId, args, signal) {
      const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
      const parentExecutionId = typeof args.parentExecutionId === 'string' ? args.parentExecutionId.trim() : undefined;
      const mode = args.mode === 'background' ? 'background' : 'wait';
      const { taskId: _taskId, parentExecutionId: _parentExecutionId, mode: _mode, ...capsuleArgs } = args;
      let capsule: DelegationCapsule;
      try {
        capsule = parseDelegationCapsule(capsuleArgs);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: 'text', text: message }],
          isError: true,
          details: {
            subagentId: '',
            errorCode: 'DELEGATION_CAPSULE_INVALID',
            profile: parentAgentId,
            status: 'failed',
          },
        };
      }
      const turn = capturedTurn ?? activeTurns.getActiveTurn(sessionId);
      const targetProfile = (capsule.profile?.trim() || parentAgentId) as AgentRole;
      const delegates = turn?.runtimePlan?.profileDelegates ?? [];
      const authorized =
        delegates.length === 0
          ? targetProfile === parentAgentId
          : targetProfile === parentAgentId || delegates.includes(targetProfile);
      if (!authorized) {
        throw new AppError('SUBAGENT_DELEGATE_DENIED', delegateDeniedText(targetProfile, parentAgentId, delegates));
      }
      const parentAccessCeiling = turn?.runtimePlan?.accessCeiling;
      if (!parentAccessCeiling) {
        throw new AppError(
          'SUBAGENT_PARENT_PLAN_REQUIRED',
          "delegation needs the delegating turn's frozen runtime plan.",
        );
      }
      const resolvedSessionId = sessionId ?? turn.eventSink?.sessionId ?? null;
      const inheritedScope = resolvedSessionId ? getDelegatedTaskScope(resolvedSessionId) : null;
      const ownerSessionId = inheritedScope?.ownerSessionId ?? resolvedSessionId;
      if (inheritedScope?.executionId && parentExecutionId && parentExecutionId !== inheritedScope.executionId) {
        throw new AppError('TASK_SCOPE_DENIED', 'parentExecutionId must match the delegated execution binding.');
      }
      const effectiveParentExecutionId = inheritedScope?.executionId ?? parentExecutionId;
      if (taskId && inheritedScope)
        await assertDescendantTask(inheritedScope.ownerSessionId, inheritedScope.rootTaskId, taskId);
      const projectRootPath = turn.eventSink?.projectRootPath ?? null;
      capsule = await admitDelegationSubjects({ ownerSessionId, taskId, capsule, targetProfile, projectRootPath });
      if (mode === 'background') {
        if (!taskId || !ownerSessionId || !startBackground) {
          throw new AppError(
            'BACKGROUND_REQUIRES_TASK',
            'background mode requires a session-owned task and background runtime.',
          );
        }
        const execution = await startBackground({
          sessionId: ownerSessionId,
          parentToolCallId: toolCallId,
          originSessionId: resolvedSessionId ?? ownerSessionId,
          taskId,
          parentExecutionId: effectiveParentExecutionId,
          parentAgentId,
          parentAccessCeiling,
          targetProfile,
          capsule,
          projectRootPath,
          projectId: turn.eventSink?.projectId ?? null,
          policyBudget: turn.policyBudget,
          subagentBudget: turn.subagentBudget,
          parentOnEvent: turn.eventSink?.onEvent,
        });
        return {
          content: [{ type: 'text', text: backgroundStartedText(execution.id, capsule) }],
          details: {
            subagentId: execution.id,
            profile: targetProfile,
            status: 'running',
            executionId: execution.id,
            generation: execution.generation,
          },
        };
      }

      let execution: TaskExecutionRecord | undefined;
      let unregisterOwner: (() => void) | undefined;
      const executionController = new AbortController();
      const forwardAbort = () => executionController.abort();
      const sourceSignal = signal ?? turn.signal;
      if (sourceSignal.aborted) forwardAbort();
      let runPromise: Promise<Awaited<ReturnType<SubagentToolHost['runSubagent']>>> | undefined;
      let releaseExecutionBudgetObserver: (() => void) | undefined;
      if (taskId) {
        if (!ownerSessionId)
          throw new AppError('TASK_EXECUTION_SESSION_REQUIRED', 'task-owned subagent requires a parent session.');
        const registry = new TaskRegistry(createSessionTaskStore(ownerSessionId));
        const parentExecution = effectiveParentExecutionId
          ? await registry.getExecution(effectiveParentExecutionId)
          : null;
        const rootBudgetId =
          parentExecution?.rootBudgetId ?? (await bindTaskRootBudget(registry, ownerSessionId, turn.policyBudget));
        const startedAt = Date.now();
        execution = await registry.startExecution(taskId, {
          mode: 'subagent',
          dispatch: 'wait',
          requestedProfileId: targetProfile,
          requiredSkillIds: capsule.requiredSkillIds,
          requestedInputArtifactRefs: delegationCapsuleArtifactRefs(capsule),
          requestedChallengeRefs: capsule.challengeRefs,
          parentExecutionId: effectiveParentExecutionId,
          rootBudgetId,
          frozenPlanRef: `capsule:sha256:${createHash('sha256').update(JSON.stringify(capsule)).digest('hex')}`,
          budget: {
            maxToolCalls: capsule.budget.maxToolCalls,
            toolCalls: 0,
            maxSubagents: capsule.budget.maxSubagents,
            subagents: 0,
            maxChildDepth: turn.policyBudget.maxChildDepth,
            childDepth: turn.subagentBudget.depth + 1,
            deadlineAt:
              capsule.budget.maxWallTimeMs === undefined && turn.policyBudget.maxWallTimeMs === Number.MAX_SAFE_INTEGER
                ? undefined
                : Math.min(
                    capsule.budget.maxWallTimeMs === undefined ? Infinity : startedAt + capsule.budget.maxWallTimeMs,
                    turn.policyBudget.wallStartedAt + turn.policyBudget.maxWallTimeMs,
                  ),
          },
        });
        unregisterOwner = registerTaskExecutionCancellationOwner(execution.id, async () => {
          executionController.abort();
          await runPromise?.catch(() => undefined);
        });
      }
      if (!sourceSignal.aborted) sourceSignal.addEventListener('abort', forwardAbort, { once: true });
      let result: Awaited<ReturnType<SubagentToolHost['runSubagent']>>;
      try {
        runPromise = host.runSubagent({
          parentAgentId,
          parentAccessCeiling,
          parentToolCallId: toolCallId,
          targetProfile,
          capsule,
          parentSessionId: sessionId ?? null,
          parentOnEvent: turn.eventSink?.onEvent,
          projectRootPath,
          projectId: turn.eventSink?.projectId ?? null,
          parentTurn: turn,
          taskId: taskId || undefined,
          executionId: execution?.id,
          taskExecutionGeneration: execution?.generation,
          restoredPolicyBudget: execution ? buildRestoredPolicyBudget(execution) : undefined,
          onPolicyBudget:
            execution && ownerSessionId
              ? (childBudget) => {
                  const registry = new TaskRegistry(createSessionTaskStore(ownerSessionId));
                  releaseExecutionBudgetObserver = attachExecutionBudgetObserver(
                    registry,
                    execution!.id,
                    execution!.generation,
                    childBudget,
                  );
                }
              : undefined,
          signal: executionController.signal,
        });
        result = await runPromise;
      } catch (error) {
        result = {
          text: error instanceof Error ? error.message : String(error),
          status: executionController.signal.aborted ? 'cancelled' : 'failed',
          subagentId: generateEventId('subagent'),
        };
      }
      const { envelope: produced, resultArtifact } = persistAndNormalizeSubagentOutcome({
        ownerSessionId,
        artifactOwnerId: execution?.id ?? result.subagentId,
        payload: result,
        outcome: result,
      });
      let envelope = produced;
      try {
        envelope = await settleWaitedExecution(execution, ownerSessionId, result, produced, resultArtifact);
      } finally {
        releaseExecutionBudgetObserver?.();
        unregisterOwner?.();
        sourceSignal.removeEventListener('abort', forwardAbort);
      }
      return {
        content: [{ type: 'text', text: subagentResultText(envelope, result, capsule) }],
        isError: delegationFailed(result, produced, envelope),
        details: {
          subagentId: result.subagentId,
          profile: targetProfile,
          status: result.status,
          executionId: execution?.id,
          generation: execution?.generation,
          errorCode: delegationErrorCode(result, envelope.error),
        },
      };
    },
  };

  return [runSubagentTool];
}
