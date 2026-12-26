import { createHash } from 'node:crypto';
import { generateEventId } from '@shared/utils/id';
import { DELEGATION_CAPSULE_JSON_SCHEMA } from '@shared/types/delegationCapsule';
import { AppError } from '@shared/errors/appError';
import { agentManifestService } from '../../settings/agent-manifests/AgentManifestService';
import { appPathService } from '../../runtime/AppPathService';
import { delegationCapsuleArtifactRefs } from '../prompt/DelegationCapsuleCompiler';
import {
  TaskRegistry,
  createSessionTaskStore,
  registerTaskExecutionCancellationOwner,
  type TaskCompletionResult,
  type TaskExecutionRecord,
  getDelegatedTaskScope,
} from '../tasks';
import { toolFailure } from '../../runtime/toolFailure';
import { freezeDelegationCapsule, parseDelegationCapsule } from './delegationCapsule';
import { admitDelegationSubjects, delegationAdmissionNotes } from './DelegationMaterials';
import { projectSubagentResult } from './SubagentResultEnvelope';
import { bindTaskRootBudget } from './TaskRootBudget';
import {
  attachExecutionBudgetObserver,
  buildRestoredPolicyBudget,
  persistAndNormalizeSubagentOutcome,
  settleSubagentTaskExecution,
} from './TaskSubagentExecution';
import type { DelegationSourceFailure } from './SubagentResultEnvelope';
import type { DelegationCapsule } from './delegationCapsule';
import type { TurnHandle } from './TurnCoordinator';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { BackgroundSubagentStart } from './BackgroundSubagentService';
import type { AgentTool, AgentToolResult } from '../agent/AgentTool';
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
  notes: readonly string[],
  execution: TaskExecutionRecord | undefined,
): string {
  const admitted = delegationAdmissionNotes(capsule);
  const notGranted = result.notGranted ?? [];
  const written = result.status === 'complete' ? [] : (result.childOutputs ?? []);
  const latest = written.slice(-WRITTEN_BEFORE_STOP_LIMIT);
  return JSON.stringify({
    taskId: execution?.taskId ?? null,
    executionId: execution?.id,
    result: projectSubagentResult(envelope),
    ...(notes.length ? { notes } : {}),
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

/**
 * The Agents this turn may delegate to: itself and its frozen delegates, never a Mission. A Mission plans and closes
 * on its report contract, which a delegated child can neither write nor meet.
 */
function delegationTargets(
  parent: string,
  delegates: readonly string[] = [],
  projectRootPath: string | null = null,
): string[] {
  const missions = new Set(
    agentManifestService
      .getEffectiveProfiles(appPathService.getRuntimePaths(), projectRootPath ?? undefined)
      .filter((profile) => profile.completionContract === 'investigation-report')
      .map((profile) => profile.id),
  );
  return [parent, ...delegates.filter((id) => id !== parent)].filter((id) => !missions.has(id));
}

/** A refused delegation target, with the Agents this turn can delegate to instead. */
const delegateDeniedText = (target: string, allowed: readonly string[]) =>
  `${target} is not an Agent this turn may delegate to. It may delegate to: ${allowed.join(', ')}. Work that needs another Agent goes to one of these, or into the plan for the phase that has that Agent.`;

const backgroundStartedText = (executionId: string, capsule: DelegationCapsule, notes: readonly string[]) =>
  [`Background subagent started: ${executionId}`, ...notes, ...delegationAdmissionNotes(capsule)].join('\n');

/**
 * What a Task-owned delegation takes from the Task's execution requirements when the Capsule leaves it out: the
 * required profile when none is named, and the required methods the Capsule does not list. The notes say what was taken.
 * A profile the Capsule names differently is left for the start to refuse.
 */
async function withTaskExecutionDefaults(
  ownerSessionId: string | null,
  taskId: string,
  capsule: DelegationCapsule,
): Promise<{ capsule: DelegationCapsule; notes: string[] }> {
  if (!taskId || !ownerSessionId) return { capsule, notes: [] };
  const required = (await new TaskRegistry(createSessionTaskStore(ownerSessionId)).getTask(taskId))
    ?.executionRequirements;
  if (!required) return { capsule, notes: [] };
  const notes: string[] = [];
  const takesProfile = !capsule.profile?.trim() && required.profileId;
  if (takesProfile) notes.push(`profile ${required.profileId} was taken from Task ${taskId} executionRequirements.`);
  const addedSkills = required.requiredSkillIds.filter((id) => !capsule.requiredSkillIds.includes(id));
  if (addedSkills.length)
    notes.push(`requiredSkillIds ${addedSkills.join(', ')} were added from Task ${taskId} executionRequirements.`);
  if (!notes.length) return { capsule, notes };
  return {
    capsule: freezeDelegationCapsule({
      ...capsule,
      ...(takesProfile ? { profile: required.profileId } : {}),
      requiredSkillIds: [...capsule.requiredSkillIds, ...addedSkills],
    }),
    notes,
  };
}

/** A nested delegation runs under the execution it belongs to; a different one the caller names is replaced and said so. */
function delegationParentExecutionId(
  inherited: { executionId?: string } | null,
  requested: string | undefined,
  notes: string[],
): string | undefined {
  if (!inherited?.executionId) return requested;
  if (requested && requested !== inherited.executionId)
    notes.push(`parentExecutionId ${requested} was replaced by this execution's own ${inherited.executionId}.`);
  return inherited.executionId;
}

/** The refusal of a background delegation names the condition it lacks and the call that meets it. */
function backgroundRequirementDenial(
  taskId: string,
  ownerSessionId: string | null,
  available: boolean,
): AppError | null {
  if (!taskId)
    return new AppError(
      'BACKGROUND_REQUIRES_TASK',
      'background mode requires taskId: create a Task with task_create and pass its id, or use mode=wait.',
    );
  if (!ownerSessionId)
    return new AppError(
      'BACKGROUND_REQUIRES_TASK',
      'background mode requires a session-owned Task; this execution has no owning session. Use mode=wait.',
    );
  if (!available)
    return new AppError(
      'BACKGROUND_REQUIRES_TASK',
      'background mode is unavailable in this runtime (no background service is attached). Use mode=wait.',
    );
  return null;
}

interface DelegationDetails {
  subagentId: string;
  profile: string;
  status: string;
  executionId?: string;
  generation?: number;
}

/**
 * A finished delegation as the parent reads it. It failed when the child did not complete, or completed work the Task
 * could not take as completed; a refused delegation reference keeps its own code, so the parent can tell a correctable
 * source from a child failure.
 */
function delegationResult(
  text: string,
  details: DelegationDetails,
  outcome: { sourceFailure?: DelegationSourceFailure; produced: TaskCompletionResult; settled: TaskCompletionResult },
): AgentToolResult<DelegationDetails> {
  const { sourceFailure, produced, settled } = outcome;
  if (details.status === 'complete' && settled.disposition === produced.disposition)
    return { content: [{ type: 'text', text }], details };
  if (settled.error === 'POLICY_LIMIT_EXCEEDED: maxWallTimeMs')
    return toolFailure('POLICY_LIMIT_EXCEEDED', text, details);
  const code = details.status === 'cancelled' ? 'SUBAGENT_CANCELLED' : (sourceFailure?.code ?? 'SUBAGENT_FAILED');
  return toolFailure(code, text, details);
}

const collectsUnder = (id: string, rootTaskId: string, tasks: readonly { id: string; parentTaskId?: string }[]) => {
  for (let current = tasks.find((item) => item.id === id); current?.parentTaskId;) {
    if (current.parentTaskId === rootTaskId) return true;
    const parentId: string = current.parentTaskId;
    current = tasks.find((item) => item.id === parentId);
  }
  return false;
};

/** A nested delegation may own only a descendant of the Task its own execution belongs to. */
async function assertDescendantTask(ownerSessionId: string, rootTaskId: string, taskId: string): Promise<void> {
  const tasks = await new TaskRegistry(createSessionTaskStore(ownerSessionId)).listTasks();
  let current = tasks.find((item) => item.id === taskId);
  while (current?.parentTaskId) {
    if (current.parentTaskId === rootTaskId) return;
    const parentId = current.parentTaskId;
    current = tasks.find((item) => item.id === parentId);
  }
  const descendants = tasks.filter((item) => collectsUnder(item.id, rootTaskId, tasks)).map((item) => item.id);
  throw new AppError(
    'TASK_SCOPE_DENIED',
    `nested delegation must target a descendant of the owning Task ${rootTaskId}; ${taskId} is not one. ${descendants.length ? `Its descendants: ${descendants.join(', ')}.` : 'It has no descendants yet: create one with task_create and parentTaskId.'}`,
  );
}

/** What a child takes from the delegating turn besides its ceiling and budgets: project, event sink and user intent. */
function inheritedFromTurn(turn: TurnHandle) {
  return {
    projectId: turn.eventSink?.projectId ?? null,
    parentOnEvent: turn.eventSink?.onEvent,
    reviewUserMessages: turn.reviewUserMessages,
  };
}

export function createSubagentTools(
  host: SubagentToolHost,
  parentAgentId: AgentRole,
  sessionId?: string | null,
  turnHandle?: TurnHandle | null,
): AgentTool[] {
  const { activeTurns, startBackground } = host;
  const capturedTurn = turnHandle ?? activeTurns.getActiveTurn(sessionId);
  const runSubagentTool: AgentTool<Record<string, unknown>, DelegationDetails> = {
    name: 'subagent',
    label: 'Subagent',
    description:
      'Delegate a self-contained task to an isolated sub-agent. It does not see your conversation. Put the necessary inputs directly in task, including the exact public URL with query parameters for a specified page. Include the goal, scope, evidence, challenges, required methods, output and stopping conditions. Set profile to the required Agent ID: naming an Agent in task text does not select it, and omitting profile selects the caller. A Mission (Debugger, Analyzer, Optimizer) is never a target, so a Mission always names the Agent it delegates to. A Task with a required profile and methods supplies them when the Capsule omits profile or requiredSkillIds (the result says so); naming a different profile is refused. Name the records it is about in subjectIds; inputArtifactRefs grants raw artifacts no record references. An ID in prose is not a grant. mode=wait waits; mode=background requires taskId. Capability requests do not grant authority. The selected Agent supplies its own model and reasoning configuration.',
    parameters: {
      ...DELEGATION_CAPSULE_JSON_SCHEMA,
      properties: {
        ...DELEGATION_CAPSULE_JSON_SCHEMA.properties,
        taskId: {
          type: 'string',
          description:
            'Pass the ID to run and settle that Task automatically. Without taskId this call changes no Task. For the same Task across delegations or evidence follow-up, pass its existing taskId each time; repeating a role or goal does not bind executions. In either wait or background mode, leave it unclaimed: do not start a direct execution with task_update(in_progress) first. Settle an existing execution before dispatching another.',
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
        return toolFailure('DELEGATION_CAPSULE_INVALID', message, {
          subagentId: '',
          profile: parentAgentId,
          status: 'failed',
        });
      }
      const turn = capturedTurn ?? activeTurns.getActiveTurn(sessionId);
      const resolvedSessionId = sessionId ?? turn?.eventSink?.sessionId ?? null;
      const inheritedScope = resolvedSessionId ? getDelegatedTaskScope(resolvedSessionId) : null;
      const ownerSessionId = inheritedScope?.ownerSessionId ?? resolvedSessionId;
      const defaults = await withTaskExecutionDefaults(ownerSessionId, taskId, capsule);
      capsule = defaults.capsule;
      const notes = defaults.notes;
      const targetProfile = (capsule.profile?.trim() || parentAgentId) as AgentRole;
      const parentAccessCeiling = turn?.runtimePlan?.accessCeiling;
      if (!parentAccessCeiling) {
        throw new AppError(
          'SUBAGENT_PARENT_PLAN_REQUIRED',
          "delegation needs the delegating turn's frozen runtime plan.",
        );
      }
      const projectRootPath = turn.eventSink?.projectRootPath ?? null;
      const allowed = delegationTargets(parentAgentId, turn.runtimePlan?.profileDelegates, projectRootPath);
      if (!allowed.includes(targetProfile)) {
        throw new AppError('SUBAGENT_DELEGATE_DENIED', delegateDeniedText(targetProfile, allowed));
      }
      const effectiveParentExecutionId = delegationParentExecutionId(inheritedScope, parentExecutionId, notes);
      if (taskId && inheritedScope)
        await assertDescendantTask(inheritedScope.ownerSessionId, inheritedScope.rootTaskId, taskId);
      capsule = await admitDelegationSubjects({ ownerSessionId, taskId, capsule, targetProfile, projectRootPath });
      if (mode === 'background') {
        const denial = backgroundRequirementDenial(taskId, ownerSessionId, startBackground !== undefined);
        if (denial || !ownerSessionId || !startBackground) throw denial!;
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
          policyBudget: turn.policyBudget,
          subagentBudget: turn.subagentBudget,
          ...inheritedFromTurn(turn),
        });
        return {
          content: [{ type: 'text', text: backgroundStartedText(execution.id, capsule, notes) }],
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
          projectRootPath,
          parentTurn: turn,
          ...inheritedFromTurn(turn),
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
      return delegationResult(
        subagentResultText(envelope, result, capsule, notes, execution),
        {
          subagentId: result.subagentId,
          profile: targetProfile,
          status: result.status,
          executionId: execution?.id,
          generation: execution?.generation,
        },
        { sourceFailure: result.sourceFailure, produced, settled: envelope },
      );
    },
  };

  return [runSubagentTool];
}
