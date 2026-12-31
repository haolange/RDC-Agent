import { createHash } from 'node:crypto';
import { isTransientScopeId, rootScopeId, subagentScopeId } from '@shared/utils/executionScope';
import { isGpuLeaseToolName } from '@shared/constants/gpuLeaseTools';
import { agentAccessCeiling, type AgentAccessCeiling } from '@shared/types/agentManifest';
import { generateEventId, nowMs } from '@shared/utils/id';
import { AppError } from '@shared/errors/appError';
import { SessionArtifactError } from '../../sessions/artifacts/sessionArtifactContract';
import { narrowerAccessCeiling } from '../../settings/agent-manifests/accessCeiling';
import { withDelegatedInteractionOwner } from '../interactions/DelegatedInteractionOwner';
import { bindUsageTurn } from '../context/usageLineage';
import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { reviewEvidenceClosure, type ReviewEvidenceClosure } from '../../investigation/reviewEvidenceClosure';
import { sessionArtifactResolver } from '../../sessions/artifacts/SessionArtifactResolver';
import {
  assertImageRefsReceipted,
  missingImageReceipts,
  toolReceiptImageRefs,
} from '../../sessions/artifacts/ToolReceiptImages';
import {
  delegatedArtifactOwner,
  delegatedArtifactReferences,
  delegatedOutputs,
  grantDelegatedArtifactAccess,
} from '../../sessions/artifacts/DelegatedArtifactAccess';
import { shellInvocationService } from '../../tools/ShellInvocationService';
import { getGpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { delegationCapsuleArtifactRefs, renderDelegationCapsuleInput } from '../prompt/DelegationCapsuleCompiler';
import { processSupervisor } from '../../runtime/ProcessSupervisor';
import { resolveGpuDelegation } from '../../gpu-tool/GpuDelegation';
/**
 * SubagentRunner — isolated sub-agent turns and the subagent tool.
 * Capsule fields are required. Dispatch may run concurrently; domain lease
 * admission and child tool effects enforce the actual resource constraints.
 */

import { appPathService } from '../../runtime/AppPathService';
import { agentManifestService } from '../../settings/agent-manifests/AgentManifestService';
import { compileDelegationCapsule } from '../prompt/DelegationCapsuleCompiler';
import { grantDelegatedLease, revokeDelegatedLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import {
  TaskRegistry,
  createSessionTaskStore,
  releaseScopeTaskStore,
  type TaskExecutionRecord,
  type TaskRecord,
  registerDelegatedTaskScope,
  getDelegatedTaskScope,
} from '../tasks';
import { delegationTraceStore } from '../workTrace/DelegationTraceStore';
import { requirementKeys } from '../tasks/taskDeliverables';
import { freezeDelegationCapsule } from './delegationCapsule';
import { createEphemeralScopeId } from './executionScope';
import {
  assertSubagentBudgetAllowsChild,
  consumeReservedSubagentSlot,
  createSubagentBudgetState,
  createPolicyBudgetState,
  finishSubagentBudgetChild,
  reserveDispatchBudget,
  startSubagentBudgetChild,
  subagentActiveWallMs,
  type PolicyBudgetState,
  type SubagentBudgetState,
  type SubagentResultStatus,
  type TurnHandle,
} from './TurnCoordinator';
import { deriveChildPolicyBudget, flushPolicyBudgetObservers } from './DelegationBudget';
import { DelegationConfigurationError } from './DelegationConfigurationError';
import { createSubagentTools, type SubagentToolHost } from './SubagentTool';
import { preloadReviewMaterial } from './ReviewMaterialPreload';
import { isReviewDelegation } from './DelegationMaterials';
import { observedDeclaration, type DelegationSourceFailure } from './SubagentResultEnvelope';
import type { InvestigationSnapshot } from '../../investigation/InvestigationSnapshot';
import type { DelegationCapsule } from './delegationCapsule';
import type { BackgroundSubagentStart } from './BackgroundSubagentService';
import type { ActiveTurnLookup, AgentProfileTurnOptions } from './orchestratorTypes';
import type { ProfileTurnRequest } from './ProfileTurnRunner';
import type { AgentTool } from '../agent/AgentTool';
import type { AgentEvent } from '@shared/types/agentRuntime';
import type { AgentRole } from '@shared/types/agent';

/** Prepares and runs one child profile turn (ProfileTurnRunner). */
export interface ProfileTurnSender {
  runChildTurn(request: ProfileTurnRequest): Promise<string>;
}

/** The system prompt an Agent runs with when its definition has no instructions (PromptPlanForTurn). */
export interface SystemPromptSource {
  systemPromptForAgent(agentId: AgentRole, prompt?: string): string;
}

/**
 * A delegated reader sees only what it is granted. The grant adds what the granted records depend on and the images a
 * granted tool receipt lists, within the parent's own grant and the closure limit; the note states what was added or
 * left out, and `notGranted` returns the same to the parent. An experiment's material set is granted whole or the
 * delegation is refused by name. A tool image cited without the receipt that produced it brings that receipt; only an
 * image no receipt lists is refused, before anything is granted.
 */
async function grantedRefsWithClosure(
  parentSessionId: string,
  requestedRefs: string[],
): Promise<{ refs: string[]; note: string; notGranted: string[]; closed: boolean }> {
  const owner = delegatedArtifactOwner(parentSessionId) ?? parentSessionId;
  const parentGrant = delegatedArtifactReferences(parentSessionId);
  const parentRefs = parentGrant ? new Set(parentGrant.map((ref) => ref.uri)) : null;
  const receipts = missingImageReceipts(sessionArtifactResolver, owner, requestedRefs)
    .map((receipt) => receipt.uri)
    .filter((uri) => !parentRefs || parentRefs.has(uri));
  const explicitRefs = [...requestedRefs, ...receipts];
  assertImageRefsReceipted(sessionArtifactResolver, owner, explicitRefs);
  const receiptNote = receipts.length
    ? `Runtime added the tool result(s) that produced the cited image(s): ${receipts.join(', ')}.\n`
    : '';
  let closure: ReviewEvidenceClosure;
  try {
    closure = reviewEvidenceClosure(
      await investigationArtifactService.snapshot(owner),
      explicitRefs,
      (uri) => !parentRefs || parentRefs.has(uri),
      (uri) => toolReceiptImageRefs(sessionArtifactResolver, owner, uri).map((image) => image.uri),
    );
  } catch (error) {
    const reason = `Runtime evidence closure unavailable: ${error instanceof Error ? error.message : String(error)}. Only the explicitly granted references are readable.`;
    return { refs: explicitRefs, note: `${receiptNote}${reason}\n`, notGranted: [reason], closed: false };
  }
  if (closure.missing.length)
    throw new AppError(
      'DELEGATION_MATERIALS_MISSING',
      `nothing was started; part of an experiment's material is outside this delegation's own grant: ${closure.missing.join(', ')}. Delegate the experiment from the session that holds all of it.`,
    );
  const added = closure.refs.length - explicitRefs.length;
  const notGranted = closure.omitted.map((item) => `${item.uri} (${item.reason})`);
  const closureNote =
    added || notGranted.length
      ? `Runtime evidence closure: ${added} dependent record or raw artifact reference(s) were added to the grant.` +
        (notGranted.length ? ` Not granted: ${notGranted.join(', ')}.` : '') +
        '\n'
      : '';
  return { refs: closure.refs, note: receiptNote + closureNote, notGranted, closed: true };
}

/**
 * The investigation records the earlier executions of a Task wrote. A later execution of the same Task revises them
 * as its own, which a different Task's child may not. The running execution has no settled result yet.
 */
async function writtenByEarlierExecutions(parentSessionId: string, taskId: string): Promise<string[]> {
  const owner = getDelegatedTaskScope(parentSessionId)?.ownerSessionId ?? parentSessionId;
  const executions = await new TaskRegistry(createSessionTaskStore(owner)).listExecutions(taskId);
  return [
    ...new Set(executions.flatMap((execution) => execution.result?.writtenArtifacts?.map((ref) => ref.uri) ?? [])),
  ];
}

/** Whether a record URI is still the newest version of its record. */
function isCurrentRecord(snapshot: InvestigationSnapshot, uri: string): boolean {
  const entry = snapshot.findRecordRef(uri);
  return entry !== null && snapshot.currentVersion(entry).artifactId === entry.artifactId;
}

/** What a child was granted, and once released, the outputs it wrote while it ran. */
interface ChildGrant {
  release: () => void;
  note: string;
  notGranted: string[];
  outputs: string[];
}

/** A child delegated without a parent session holds no grant. */
function emptyChildGrant(): ChildGrant {
  return { release: () => undefined, note: '', notGranted: [], outputs: [] };
}

/**
 * Freezes what the child may read (with its evidence closure) and which investigation kinds its profile may write. A
 * review also gets the records it judges, already read, and the lines their Claims cite.
 */
async function grantChild(
  childSessionId: string,
  parentSessionId: string,
  capsule: DelegationCapsule,
  target: { investigationWrites?: readonly string[]; skills: readonly string[] },
  ownedTask: TaskRecord | null,
): Promise<ChildGrant> {
  const granted = await grantedRefsWithClosure(parentSessionId, delegationCapsuleArtifactRefs(capsule));
  const owner = delegatedArtifactOwner(parentSessionId) ?? parentSessionId;
  const writtenBefore = ownedTask ? await writtenByEarlierExecutions(parentSessionId, ownedTask.id) : [];
  const others = writtenBefore.filter((uri) => !granted.refs.includes(uri));
  const records = others.length ? await investigationArtifactService.snapshot(owner) : null;
  const release = grantDelegatedArtifactAccess(
    childSessionId,
    parentSessionId,
    granted.refs,
    target.investigationWrites ?? [],
    undefined,
    writtenBefore.filter((uri) => !records || granted.refs.includes(uri) || isCurrentRecord(records, uri)),
  );
  const review =
    !!ownedTask?.executionRequirements?.independentOfTaskIds.length || isReviewDelegation(capsule, target.skills);
  const outputs: string[] = [];
  return {
    release: () => {
      outputs.push(...delegatedOutputs(childSessionId));
      release();
    },
    note:
      granted.note +
      // Without the closure the records themselves were unreadable, and the note says so.
      (review && granted.closed ? await preloadReviewMaterial(childSessionId, owner) : ''),
    notGranted: granted.notGranted,
    outputs,
  };
}

function assertGpuDelegationAllowed(tools: readonly string[], parentTurn?: TurnHandle | null) {
  if (!tools.some(isGpuLeaseToolName) || parentTurn?.runtimePlan?.policy.deniedTools.includes('gpu')) {
    throw new AppError(
      'GPU_LEASE_DELEGATE_DENIED',
      'The target Profile must declare gpu and parent policy must permit it.',
    );
  }
}

/** One delegated run, as the subagent tool or the background service starts it. */
export interface SubagentRunInput {
  parentAgentId: AgentRole;
  parentToolCallId: string;
  targetProfile: AgentRole;
  capsule: DelegationCapsule;
  parentSessionId?: string | null;
  parentOnEvent?: (event: AgentEvent) => void;
  projectRootPath?: string | null;
  projectId?: string | null;
  parentTurn?: TurnHandle | null;
  /** The delegating turn's frozen ceiling; the child runs with the stricter of it and its own. */
  parentAccessCeiling: AgentAccessCeiling;
  detached?: boolean;
  policyBudget?: TurnHandle['policyBudget'];
  restoredPolicyBudget?: TurnHandle['policyBudget'];
  onPolicyBudget?: (budget: TurnHandle['policyBudget']) => void;
  subagentBudget?: TurnHandle['subagentBudget'];
  /** The root conversation's human messages, for the child's own auto-review. */
  reviewUserMessages?: TurnHandle['reviewUserMessages'];
  signal?: AbortSignal | null;
  childSessionId?: string;
  taskId?: string;
  executionId?: string;
  taskExecutionGeneration?: number;
  beforeProviderRequestMessages?: AgentProfileTurnOptions['beforeProviderRequestMessages'];
  onProviderRequestCommitted?: AgentProfileTurnOptions['onProviderRequestCommitted'];
}

/** What one delegated run returns to the delegating tool. */
export interface SubagentRunOutcome {
  text: string;
  status: SubagentResultStatus;
  subagentId: string;
  policyBudget?: TurnHandle['policyBudget'];
  completionDeclaration?: import('./TurnCoordinator').TurnCompletionDeclaration | null;
  sourceFailure?: DelegationSourceFailure;
  /** Material the grant found but did not give the child, with the reason; the parent decides whether it matters. */
  notGranted?: string[];
  /** Records and tool outputs the child wrote; a failed or cancelled run returns them so its work is not redone. */
  childOutputs?: string[];
}

export interface SubagentRunnerDeps {
  prompts: SystemPromptSource;
  activeTurns: ActiveTurnLookup;
}

/** The child's budget under its parent's: the policy's caps, one level deeper, under the same root mission. */
function childSubagentBudget(parent: SubagentBudgetState, policy: PolicyBudgetState | undefined): SubagentBudgetState {
  return createSubagentBudgetState(
    {
      ...parent.budget,
      maxDepth: policy?.maxChildDepth ?? parent.budget.maxDepth,
      maxChildren: policy?.maxSubagents ?? parent.budget.maxChildren,
      maxAggregateToolCalls: policy?.maxToolCalls ?? parent.budget.maxAggregateToolCalls,
    },
    parent.depth + 1,
    parent.investigationMission,
  );
}

export class SubagentRunner implements SubagentToolHost {
  readonly activeTurns: ActiveTurnLookup;
  startBackground?: (input: BackgroundSubagentStart) => Promise<TaskExecutionRecord>;
  private profileTurns!: ProfileTurnSender;

  constructor(private readonly deps: SubagentRunnerDeps) {
    this.activeTurns = deps.activeTurns;
  }

  /** Wired once by the composition root: a child turn runs through the profile-turn runner whose tools include this runner's. */
  bindProfileTurns(profileTurns: ProfileTurnSender): void {
    this.profileTurns = profileTurns;
  }

  setBackgroundStarter(starter: (input: BackgroundSubagentStart) => Promise<TaskExecutionRecord>): void {
    this.startBackground = starter;
  }

  async runSubagent(input: SubagentRunInput): Promise<SubagentRunOutcome> {
    const capsule = input.capsule;
    const gpuDelegation = resolveGpuDelegation(capsule.domainExtensions);
    const task = capsule.task;
    // Resolve and authorize the exact project profile before mutating parent budgets or emitting a child event.
    const effectiveProfiles = agentManifestService.getEffectiveProfiles(
      appPathService.getRuntimePaths(),
      input.projectRootPath ?? undefined,
    );
    const rejectConfiguration = (code: DelegationConfigurationError['code'], text: string) => {
      const subagentId = generateEventId('subagent');
      const childSessionId =
        input.childSessionId ?? subagentScopeId(input.parentSessionId ?? createEphemeralScopeId(), subagentId);
      const ownerSessionId = input.parentSessionId ? rootScopeId(input.parentSessionId) : undefined;
      if (ownerSessionId) {
        delegationTraceStore.start(ownerSessionId, {
          parentToolCallId: input.parentToolCallId,
          task,
          profile: input.targetProfile,
          mode: input.detached ? 'background' : 'wait',
          executionId: input.executionId,
          generation: input.taskExecutionGeneration,
          taskId: input.taskId,
          childSessionId,
          invocation: JSON.stringify(capsule),
          status: 'running',
          startedAt: nowMs(),
        });
        delegationTraceStore.finish(
          ownerSessionId,
          input.parentToolCallId,
          `${childSessionId}\u0000${input.executionId ?? ''}\u0000${input.taskExecutionGeneration ?? ''}`,
          'failed',
          text,
          code,
        );
      }
      return { text, status: 'failed' as const, subagentId };
    };
    const targetDefinition = effectiveProfiles.find((entry) => entry.id === input.targetProfile && entry.enabled);
    if (!targetDefinition) {
      return rejectConfiguration('AGENT_PROFILE_UNAVAILABLE', 'AGENT_PROFILE_UNAVAILABLE: ' + input.targetProfile);
    }
    // A child never does more than the turn that delegated to it.
    const definition = {
      ...targetDefinition,
      accessCeiling: narrowerAccessCeiling(agentAccessCeiling(targetDefinition), input.parentAccessCeiling),
    };
    if (gpuDelegation.requiresLease) assertGpuDelegationAllowed(definition.tools, input.parentTurn);
    if (!definition.compiledRoute.providerId || !definition.compiledRoute.modelId) {
      return rejectConfiguration(
        'MODEL_ROUTE_REQUIRED',
        `MODEL_ROUTE_REQUIRED: ${input.targetProfile} has no configured model route; configure this Agent in Settings.`,
      );
    }
    const effectiveProfileIds = effectiveProfiles.filter((entry) => entry.enabled).map((entry) => entry.id);
    const systemPrompt = definition.instructions.trim() || this.deps.prompts.systemPromptForAgent(input.targetProfile);

    const parentBudget = input.subagentBudget ?? input.parentTurn?.subagentBudget ?? createSubagentBudgetState();
    assertSubagentBudgetAllowsChild(parentBudget);
    const policyBudget = input.policyBudget ?? input.parentTurn?.policyBudget;
    if (policyBudget && parentBudget.depth >= policyBudget.maxChildDepth) {
      throw new AppError('POLICY_LIMIT_EXCEEDED', `maxChildDepth ${policyBudget.maxChildDepth}.`);
    }
    const prepaid = consumeReservedSubagentSlot(policyBudget);
    if (policyBudget && !prepaid) {
      if (Date.now() - policyBudget.wallStartedAt >= policyBudget.maxWallTimeMs) {
        throw new AppError('POLICY_LIMIT_EXCEEDED', `maxWallTimeMs ${policyBudget.maxWallTimeMs}.`);
      }
      if (policyBudget.subagents >= policyBudget.maxSubagents) {
        throw new AppError('POLICY_LIMIT_EXCEEDED', `maxSubagents ${policyBudget.maxSubagents}.`);
      }
      const reserved = reserveDispatchBudget(policyBudget, { toolCalls: 0, subagents: 1 });
      if (!reserved.ok) throw new AppError('POLICY_LIMIT_EXCEEDED', reserved.reason);
      await flushPolicyBudgetObservers(policyBudget);
      consumeReservedSubagentSlot(policyBudget);
    }
    const childPolicyBudget = deriveChildPolicyBudget(
      policyBudget ?? createPolicyBudgetState(),
      capsule.budget,
      input.restoredPolicyBudget,
    );

    const subagentId = generateEventId('subagent');
    // 子 agent 用独立 sessionId 段隔离 context/messages（不污染父线程持久化）。
    const subagentSessionId =
      input.childSessionId ??
      (input.parentSessionId ? subagentScopeId(input.parentSessionId, subagentId) : createEphemeralScopeId());

    const childAbort = new AbortController();
    // Re-read after each await: the wall-time deadline and the parent signal abort the child while it runs.
    const childAborted = () => childAbort.signal.aborted;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const armDeadline = () => {
      const remaining = childPolicyBudget.wallStartedAt + childPolicyBudget.maxWallTimeMs - Date.now();
      deadlineTimer = setTimeout(
        () => {
          if (remaining > 2_147_000_000) armDeadline();
          else childAbort.abort(new AppError('POLICY_LIMIT_EXCEEDED', 'maxWallTimeMs'));
        },
        Math.max(0, Math.min(remaining, 2_147_000_000)),
      );
      deadlineTimer.unref();
    };
    if (childPolicyBudget.maxWallTimeMs < Number.MAX_SAFE_INTEGER) armDeadline();
    const parentSignal = input.detached ? (input.signal ?? null) : (input.signal ?? input.parentTurn?.signal ?? null);
    const onParentAbort = () => {
      try {
        childAbort.abort();
      } catch {
        // ignore
      }
    };
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const ownerSessionId = input.parentSessionId ? rootScopeId(input.parentSessionId) : null;
    const traceIdentity = `${subagentSessionId}\u0000${input.executionId ?? ''}\u0000${input.taskExecutionGeneration ?? ''}`;
    if (ownerSessionId)
      delegationTraceStore.start(ownerSessionId, {
        parentToolCallId: input.parentToolCallId,
        task,
        profile: input.targetProfile,
        mode: input.detached ? 'background' : 'wait',
        executionId: input.executionId,
        generation: input.taskExecutionGeneration,
        taskId: input.taskId,
        childSessionId: subagentSessionId,
        invocation: JSON.stringify(capsule),
        status: 'running',
        startedAt: nowMs(),
      });

    // 组装子 agent system prompt（目标 profile instructions）
    let resultText = '';
    let resultStatus: SubagentResultStatus = 'complete';
    let sourceFailure: DelegationSourceFailure | undefined;
    let configurationError: DelegationConfigurationError['code'] | undefined;
    let childPromise: Promise<string> | null = null;
    let completionDeclaration: import('./TurnCoordinator').TurnCompletionDeclaration | null = null;
    const childBudget = childSubagentBudget(parentBudget, policyBudget);

    let finishLifecycle!: () => void;
    const lifecycleFinished = new Promise<void>((resolve) => {
      finishLifecycle = resolve;
    });
    const unregisterProducer = input.detached
      ? undefined
      : input.parentTurn?.registerProducer({
          id: subagentSessionId,
          abort: () => onParentAbort(),
          join: () => lifecycleFinished,
        });

    let childGrant = emptyChildGrant();
    const inheritedTaskScope = input.parentSessionId ? getDelegatedTaskScope(input.parentSessionId) : null;
    const releaseTaskScope =
      input.taskId && input.parentSessionId
        ? registerDelegatedTaskScope(subagentSessionId, {
            ownerSessionId: inheritedTaskScope?.ownerSessionId ?? input.parentSessionId,
            rootTaskId: input.taskId,
            executionId: input.executionId,
            generation: input.taskExecutionGeneration,
          })
        : undefined;
    const releaseUsageTurn = bindUsageTurn(subagentSessionId, input);
    const childStartedAt = Date.now();
    startSubagentBudgetChild(parentBudget, childStartedAt);
    childBudget.wallStartedAt = childStartedAt - subagentActiveWallMs(parentBudget, childStartedAt);
    // The child's own turn is active throughout nested delegations.
    childBudget.activeChildren = 1;
    try {
      if (childAborted()) {
        throw new DOMException('Aborted', 'AbortError');
      }
      input.onPolicyBudget?.(childPolicyBudget);
      const frozenCapsule = freezeDelegationCapsule(capsule);
      const ownedTask =
        input.taskId && input.parentSessionId
          ? await new TaskRegistry(
              createSessionTaskStore(inheritedTaskScope?.ownerSessionId ?? input.parentSessionId),
            ).getTask(input.taskId)
          : null;
      if (input.parentSessionId) {
        try {
          childGrant = await grantChild(subagentSessionId, input.parentSessionId, frozenCapsule, definition, ownedTask);
        } catch (error) {
          if (error instanceof SessionArtifactError) {
            sourceFailure = { code: error.code, message: error.message };
          }
          throw error;
        }
      } else if (
        frozenCapsule.inputArtifactRefs.length ||
        frozenCapsule.challengeRefs.length ||
        frozenCapsule.acceptedFacts.some((fact) => fact.sourceRefs.length)
      ) {
        throw new AppError('ARTIFACT_SESSION_DENIED', 'delegation references require a parent session.');
      }
      const taskContract = ownedTask
        ? '\nRuntime Task completion contract (output keys, not source instructions): ' +
          JSON.stringify({
            taskId: ownedTask.id,
            completionRequirements: ownedTask.completionRequirements,
            rule: 'Return every completionRequirements key verbatim as a key in turn_complete.result.outputs. A text value is the complete deliverable; an evidence value lists the IDs of the current Claim, Evidence or Experiment records that support it, comma-separated. Runtime persists the result; do not invent its reference.',
          })
        : '';
      const artifactReferences = delegatedArtifactReferences(subagentSessionId) ?? [];
      const artifactInput = artifactReferences.length
        ? `Runtime-granted artifact references (read by URI; each is bound to its granted version):\n${artifactReferences.map((ref) => ref.uri).join('\n')}\n`
        : '';
      const childInput = artifactInput + childGrant.note + renderDelegationCapsuleInput(frozenCapsule) + taskContract;
      if (ownerSessionId)
        delegationTraceStore.updateTask(
          ownerSessionId,
          input.parentToolCallId,
          traceIdentity,
          { capsule: frozenCapsule, completionRequirements: requirementKeys(ownedTask?.completionRequirements ?? []) },
          childInput,
        );
      const capsuleSegments = [...compileDelegationCapsule(frozenCapsule), ...gpuDelegation.segments];
      if (gpuDelegation.requiresLease) {
        if (!input.parentSessionId?.trim()) {
          throw new AppError('GPU_LEASE_DELEGATE_DENIED', 'GPU capability requested but no parent session.');
        }
        const ownerTurnId = input.parentTurn?.turnId.trim() ?? '';
        if (!ownerTurnId) {
          throw new AppError('GPU_LEASE_DELEGATE_DENIED', 'GPU capability requested but parent turn id is missing.');
        }
        grantDelegatedLease({
          parentSessionId: input.parentSessionId,
          childSessionId: subagentSessionId,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ownerTurnId,
        });
      }
      childPromise = withDelegatedInteractionOwner(
        {
          ownerSessionId: input.parentSessionId ?? subagentSessionId,
          childSessionId: subagentSessionId,
          executionId: input.executionId ?? subagentId,
        },
        () =>
          this.profileTurns.runChildTurn({
            agentId: input.targetProfile,
            content: childInput,
            sessionId: subagentSessionId,
            projectRootPath: input.projectRootPath,
            projectId: input.projectId,
            systemPrompt,
            effectiveProfile: definition,
            effectiveProfileIds,
            signal: childAbort.signal,
            policyBudget: childPolicyBudget,
            subagentBudget: childBudget,
            reviewUserMessages: input.reviewUserMessages ?? undefined,
            // This is the resolved child Agent's frozen route, not a parent-supplied override.
            modelOverride: {
              providerId: definition.compiledRoute!.providerId,
              modelId: definition.compiledRoute!.modelId,
            },
            ...(definition.reasoningLevel
              ? { turnControls: { reasoningLevel: definition.reasoningLevel, maxContextMode: false, fastModel: false } }
              : {}),
            extraPromptSegments: capsuleSegments,
            frozenDelegationCapsule: frozenCapsule,
            preloadSkillIds: frozenCapsule.requiredSkillIds,
            onTaskPreparation: async (preparation) => {
              if (ownedTask && input.executionId && input.taskExecutionGeneration !== undefined) {
                const capsuleHash = createHash('sha256').update(JSON.stringify(frozenCapsule)).digest('hex');
                if (preparation.capsuleHash !== capsuleHash)
                  throw new AppError('TASK_EXECUTION_REQUIREMENTS', 'prepared Capsule differs from dispatched work.');
                await new TaskRegistry(
                  createSessionTaskStore(inheritedTaskScope?.ownerSessionId ?? input.parentSessionId!),
                ).bindExecutionPreparation(input.executionId, input.taskExecutionGeneration, preparation);
              }
              if (ownerSessionId && preparation.providerId && preparation.modelId && preparation.reasoningLevel) {
                delegationTraceStore.setPreparedRoute(ownerSessionId, input.parentToolCallId, traceIdentity, {
                  providerId: preparation.providerId,
                  modelId: preparation.modelId,
                  reasoningLevel: preparation.reasoningLevel,
                });
              }
            },
            beforeProviderRequestMessages: input.beforeProviderRequestMessages,
            onProviderRequestCommitted: input.onProviderRequestCommitted,
            excludeGpuLeaseTools: !gpuDelegation.requiresLease,
            onTerminalContext: (terminal) => {
              completionDeclaration = observedDeclaration(terminal.completionDeclaration, ownedTask, subagentSessionId);
            },
            onEvent: (event: AgentEvent) => {
              if (event.type === 'approval.requested' || event.type === 'approval.answered') {
                if (ownerSessionId)
                  delegationTraceStore.event(ownerSessionId, input.parentToolCallId, traceIdentity, event);
                input.parentOnEvent?.(event);
                return;
              }
              if (!input.detached && input.parentTurn && !input.parentTurn.isLive(input.parentTurn.generation)) {
                return;
              }
              if (ownerSessionId)
                delegationTraceStore.event(ownerSessionId, input.parentToolCallId, traceIdentity, event);
              if (ownerSessionId && event.type === 'tool.completed') {
                const completed = event.payload;
                if (completed.toolName === 'subagent' && completed.toolCallId) {
                  delegationTraceStore.setParentReceipt(ownerSessionId, completed.toolCallId, completed.result);
                }
              }
            },
          }),
      );
      resultText = await childPromise;
      if (childAborted()) {
        resultStatus = 'cancelled';
        const reason = childAbort.signal.reason;
        if (reason instanceof Error && reason.message.startsWith('POLICY_LIMIT_EXCEEDED: maxWallTimeMs')) {
          resultText = reason.message;
        }
      }
    } catch (error) {
      const aborted = childAborted() || (error instanceof Error && error.name === 'AbortError');
      resultStatus = aborted ? 'cancelled' : 'failed';
      if (!aborted && error instanceof DelegationConfigurationError) configurationError = error.code;
      const reason = childAbort.signal.reason;
      resultText =
        aborted && reason instanceof Error && reason.message.startsWith('POLICY_LIMIT_EXCEEDED: maxWallTimeMs')
          ? reason.message
          : error instanceof Error
            ? error.message
            : String(error);
    } finally {
      try {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        await processSupervisor.joinExecutionProcesses(subagentSessionId);
        const lease = getGpuContextLease(subagentSessionId);
        revokeDelegatedLease(subagentSessionId, {
          operationStopped: !!lease && !shellInvocationService.hasUnconfirmedProcesses(lease.contextId),
        });
        childGrant.release();
        releaseTaskScope?.();
        if (isTransientScopeId(subagentSessionId)) releaseScopeTaskStore(subagentSessionId);
        unregisterProducer?.();
        releaseUsageTurn();
        parentSignal?.removeEventListener('abort', onParentAbort);
      } finally {
        finishSubagentBudgetChild(parentBudget);
        finishLifecycle();
      }
    }

    if (ownerSessionId)
      delegationTraceStore.finish(
        ownerSessionId,
        input.parentToolCallId,
        traceIdentity,
        resultStatus,
        resultText,
        configurationError,
      );

    return {
      text: resultText,
      status: resultStatus,
      subagentId,
      policyBudget: childPolicyBudget,
      completionDeclaration,
      ...(resultStatus === 'failed' && sourceFailure ? { sourceFailure } : {}),
      notGranted: childGrant.notGranted,
      childOutputs: childGrant.outputs,
    };
  }

  createSubagentTools(
    parentAgentId: AgentRole,
    sessionId?: string | null,
    turnHandle?: TurnHandle | null,
  ): AgentTool[] {
    return createSubagentTools(this, parentAgentId, sessionId, turnHandle);
  }
}
