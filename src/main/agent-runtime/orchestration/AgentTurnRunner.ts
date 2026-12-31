import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
/**
 * AgentTurnRunner — runs one prepared agent turn in named phases over an explicit AgentTurnRun:
 * begin (scope, hook, turn), setup (completion guards, tools, executor, slot), subscription
 * (AgentTurnSubscription), prompt, and finalization. Slot construction lives in AgentSlotFactory.
 */

import { GENERAL_AGENT_ID } from '@shared/types/agent';
import { generateEventId, nowMs } from '@shared/utils/id';
import { delegatedArtifactReferences } from '../../sessions/artifacts/DelegatedArtifactAccess';
import { providerFirstByteTimeoutMs } from '../providers/internal/streamWatchdog';
import { isExplicitStructuredToolCallingRejection } from '../capabilities/RouteCapabilityResolver';
import { dispatchRuntimeHooks } from '../../hooks/runtimeHookDispatch';
import { assertApprovedExecutionCurrent } from '../../sessions/run/handoffSkills';
import { INDEPENDENT_REVIEW_PROFILE_ID } from '../../sessions/run/investigationPlanContract';
import { getGpuTurnBinding } from '../../gpu-tool/GpuTurnBindings';
import { GpuRecoveryBlockedError } from './RuntimeCaptureRecovery';
import {
  turnCoordinator,
  createSubagentBudgetState,
  createPolicyBudgetState,
  DEFAULT_SUBAGENT_BUDGET,
  type TurnHandle,
} from './TurnCoordinator';
import { agentSlotKey, type AgentSlot, type AgentSlotRegistry } from './AgentSlotRegistry';
import { requireExecutionScopeId } from './executionScope';
import {
  requireDirectTaskSettlement,
  settleJoinedTurnTaskExecutions,
  settleUnfinishedDirectTasks,
} from './DirectTaskTurnLifecycle';
import { createTurnClosingReview } from './TurnClosingReview';
import { cancelTurnInteractionRequests } from './cancelTurnInteractionRequests';
import { completionBudgetEvidence } from './CompletionBudgetEvidence';
import { createExecutionStatusTail, withToolBudget } from './ExecutionStatusTail';
import { createOrReuseAgentSlot, type AgentSlotRequest } from './AgentSlotFactory';
import { ApprovedCaptureController } from './ApprovedCaptureController';
import { createApprovedCaptureHost } from './ApprovedCaptureHost';
import {
  createApprovedGoalClosingCheck,
  createCaptureRestorationFeedback,
  createMissionPlanningFeedback,
  createTerminalResponseGuard,
  installCompletionReadinessGaps,
  recordTerminalReplayRestoration,
} from './AgentTurnCompletionGuards';
import { subscribeAgentTurnEvents, type AgentTurnOutput } from './AgentTurnSubscription';
import { createTurnPermissionReview } from './TurnPermissionReview';
import { persistToolCallingRejection, reportRouteDiagnostics } from './AgentTurnCapabilityObservations';
import type { AgentEventBridgeContext } from '../AgentEventBridge';

const HARD_CAPTURE_INTEGRITY_CODES: ReadonlySet<string> = new Set([
  'GPU_CAPTURE_SCOPE_INVALID',
  'PLAN_REVIEW_SCOPE_CHANGED',
]);

function appendOfflineCaptureNote(content: UserMessage['content'], note: string | null): UserMessage['content'] {
  if (!note) return content;
  if (typeof content === 'string') return `${content}\n\n${note}`;
  return [...content, { type: 'text', text: note }];
}
import type {
  TurnCompletionReadinessValidator,
  TurnCompletionReceipt,
  TurnCompletionValidator,
} from '../agent/TurnCompletionValidator';
import type { CompletionArtifactRef } from '../../sessions/run/executionOffer';
import type {
  AgentTurnOptions,
  PreparedAgentRuntime,
  ResolvedRuntimeTools,
  RuntimeToolResolver,
  ToolExecutorRuntimeContext,
} from './orchestratorTypes';
import type { McpConnectionLease } from './McpConnectionCoordinator';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import type { EffectiveModel, RequestPlan } from '@shared/types/providerCapability';
import type { Message, StreamOptions, ToolDefinition, UserMessage } from '../core/types';
import type { ToolExecutor } from '../agent/AgentLoop';
import type { AgentRole } from '@shared/types/agent';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';

/** Creates the executor a turn runs its tool calls through (ToolExecutorFactory). */
export interface TurnToolExecutors {
  createToolExecutor(
    agentId: AgentRole,
    toolAllowlist: string[],
    sessionId?: string | null,
    runtimeContext?: ToolExecutorRuntimeContext,
  ): ToolExecutor;
}

export interface AgentTurnRunnerDeps {
  validateCompletion: TurnCompletionValidator;
  validateCompletionReadiness: TurnCompletionReadinessValidator;
  slots: AgentSlotRegistry;
  deferredActivation: DeferredToolActivationTracker;
  tools: RuntimeToolResolver;
  toolExecutors: TurnToolExecutors;
}

export interface AgentTurnInput {
  agentId: AgentRole;
  content: string;
  providerId: string;
  modelId: string;
  profileId: string;
  runId?: string;
  sessionId?: string | null;
  turnId?: string;
  toolAllowlist: string[];
  options?: AgentTurnOptions;
  projectRootPath?: string | null;
  projectId?: string | null;
  effectiveModel?: EffectiveModel;
  contextWindow?: number;
  contextTokenLimit: number;
  initialMessages?: Message[];
  contextDiagnostic?: Record<string, unknown>;
  preparedRuntime?: PreparedAgentRuntime;
  terminalContext?: (
    messages: Message[],
    status: 'complete' | 'stopped' | 'error',
    pendingHandoff?: import('./TurnCoordinator').PendingHandoff,
    completionDeclaration?: import('./TurnCoordinator').TurnCompletionDeclaration | null,
    approvedPlan?: TurnHandle['approvedPlan'],
    completionReceipt?: TurnCompletionReceipt,
  ) => void;
}

/** What one turn owns from beginTurn to endTurn; every later phase reads and updates it. */
export interface AgentTurnRun {
  readonly input: AgentTurnInput;
  readonly preparedRuntime: PreparedAgentRuntime;
  readonly requestPlan: RequestPlan;
  readonly effectiveModel: EffectiveModel | null;
  readonly executionScopeId: string;
  readonly turnHandle: TurnHandle;
  readonly mcpLease: McpConnectionLease | null;
  slotKey: string;
  slot: AgentSlot | null;
  unsubscribe: (() => void) | null;
  unregisterAgentProducer: (() => void) | null;
  abortListener: (() => void) | null;
  turnEnded: boolean;
  setupCleanupComplete: boolean;
  captureRestorationNeededForPartial: boolean;
}

/** Facts the setup phase fixes for the subscription, prompt and finalization phases. */
export interface AgentTurnSetup {
  readonly activeSlot: AgentSlot;
  readonly effectivePlan: EffectiveRuntimePlan;
  readonly runtimeTools: ResolvedRuntimeTools;
  readonly sharedEventContext: AgentEventBridgeContext;
  readonly turnGeneration: number;
  readonly missionPlanningFeedback: () => string | undefined;
  readonly userMessage: UserMessage;
}

function buildTurnCompletionReceipt(
  turnHandle: TurnHandle,
  effectivePlan: EffectiveRuntimePlan,
  finalAnswerText: string,
  deliveredReport: CompletionArtifactRef | void,
): TurnCompletionReceipt {
  const captureRestoreFailures = turnHandle.completionDeclaration?.captureRestoreFailures;
  return {
    turnId: turnHandle.turnId,
    initialRuntimePlanFingerprint: effectivePlan.fingerprint,
    runtimePlanFingerprint: turnHandle.runtimePlan?.fingerprint ?? effectivePlan.fingerprint,
    runtimeEpochs: structuredClone(turnHandle.runtimeEpochs),
    finalAnswerText,
    ...(deliveredReport ? { deliveredReport } : {}),
    ...(captureRestoreFailures?.length ? { captureRestoreFailures: structuredClone(captureRestoreFailures) } : {}),
  };
}

type TerminalStatus = 'complete' | 'stopped' | 'error';

export class AgentTurnRunner {
  constructor(private readonly deps: AgentTurnRunnerDeps) {}

  getOrCreateAgentSlot(request: AgentSlotRequest): AgentSlot {
    return createOrReuseAgentSlot(this.deps, request);
  }

  async runAgentTurn(input: AgentTurnInput): Promise<string> {
    const run = await this.beginAgentTurn(input);
    try {
      const setup = await this.setupAgentTurn(run);
      const output = subscribeAgentTurnEvents(run, setup);
      return await this.promptAgentTurn(run, setup, output);
    } catch (error) {
      await this.cleanupFailedSetup(run);
      throw error;
    }
  }

  /** Validate the prepared turn, admit its scope through the turn.before-start hook and begin the turn. */
  private async beginAgentTurn(input: AgentTurnInput): Promise<AgentTurnRun> {
    if (!input.providerId || !input.modelId) {
      throw new Error('No provider/model route is configured for this agent.');
    }

    const requestPlan = input.options?.requestPlan;
    if (!requestPlan) {
      throw new Error('RequestPlan is required for every provider request.');
    }
    if (!input.preparedRuntime) {
      throw new AppError(
        'TURN_NOT_PREPARED',
        'preparedRuntime is required; call prepareTurnContext/prepareProfileTurn before runAgentTurn.',
      );
    }
    const preparedRuntime = input.preparedRuntime;
    const turnPolicy = preparedRuntime.effectivePlan.policy;
    const mcpLease: McpConnectionLease | null = preparedRuntime.mcpLease ?? null;
    let executionScopeId: string;
    try {
      executionScopeId = requireExecutionScopeId(input.sessionId);
    } catch (error) {
      await mcpLease?.release({ discardIfIdle: true });
      throw error;
    }
    const sessionKey = executionScopeId;
    const turnHooksAllowed = await dispatchRuntimeHooks('turn.before-start', {
      agentId: input.agentId,
      sessionId: executionScopeId,
      projectRoot: input.projectRootPath ?? undefined,
      payload: { turnId: input.turnId, runId: input.runId },
    });
    if (!turnHooksAllowed) {
      await mcpLease?.release({ discardIfIdle: true });
      throw new AppError('HOOK_DENIED', 'turn.before-start');
    }
    let turnHandle: TurnHandle;
    try {
      turnHandle = await turnCoordinator.beginTurn({
        sessionKey,
        turnId: input.turnId ?? generateEventId('turn'),
        runId: input.runId,
        parentSignal: input.options?.signal,
        subagentBudget:
          input.options?.subagentBudget ??
          createSubagentBudgetState({
            ...DEFAULT_SUBAGENT_BUDGET,
            maxAggregateWallMs: turnPolicy.maxWallTimeMs,
          }),
        policyBudget: createPolicyBudgetState(
          turnPolicy,
          input.options?.subagentBudget?.depth ?? 0,
          input.options?.policyBudget,
        ),
      });
    } catch (error) {
      await mcpLease?.release({ discardIfIdle: true });
      throw error;
    }
    return {
      input,
      preparedRuntime,
      requestPlan,
      effectiveModel: input.effectiveModel ?? null,
      executionScopeId,
      turnHandle,
      mcpLease,
      slotKey: '',
      slot: null,
      unsubscribe: null,
      unregisterAgentProducer: null,
      abortListener: null,
      turnEnded: false,
      setupCleanupComplete: false,
      captureRestorationNeededForPartial: false,
    };
  }

  /** Completion guards, Task preparation, event sink, live tools, approved capture, executor, diagnostics and slot. */
  private async setupAgentTurn(run: AgentTurnRun): Promise<AgentTurnSetup> {
    const { input, preparedRuntime, requestPlan, turnHandle, executionScopeId } = run;
    const { promptPlan, routeCapability } = preparedRuntime;
    const toolCallsAtEntry = turnHandle.policyBudget.toolCalls;
    const { closingCheck, captureRestorationFeedback } = this.installCompletionGuards(run);
    run.slotKey = agentSlotKey(executionScopeId, input.agentId);
    turnHandle.taskPreparation = this.describeTaskPreparation(run);
    turnHandle.reviewUserMessages = input.options?.reviewUserMessages ?? null;
    turnHandle.verifyUserOverrideMessage = input.options?.verifyUserOverrideMessage ?? null;
    turnHandle.eligibleUserOverrideMessages = input.options?.eligibleUserOverrideMessages ?? null;
    await input.options?.onTaskPreparation?.(turnHandle.taskPreparation);
    const turnGeneration = turnHandle.generation;
    turnHandle.eventSink = {
      onEvent: (event) => {
        if (!turnHandle.isLive(turnGeneration)) return;
        input.options?.onEvent?.(event);
      },
      sessionId: executionScopeId,
      requestId: input.options?.requestId ?? null,
      projectRootPath: input.projectRootPath ?? null,
      projectId: input.projectId ?? null,
      agentId: input.agentId,
    };
    const { runtimeTools, activeToolDefinitions, sharedEventContext } = this.bindTurnTools(run);
    const effectivePlan = preparedRuntime.effectivePlan;
    const offlineNotice = await this.prepareCaptureRestoration(run);
    const toolExecutor = this.createTurnToolExecutor(
      run,
      sharedEventContext,
      activeToolDefinitions,
      runtimeTools.toolMap,
    );
    const promptCache = preparedRuntime.promptCache;
    const streamOptions: StreamOptions = {
      temperature: requestPlan.temperature,
      reasoning: requestPlan.reasoningWire,
      reasoningVisibility: requestPlan.reasoningWire.selection === 'off' ? 'none' : routeCapability.reasoningVisibility,
      signal: input.options?.signal,
      firstChunkTimeoutMs: providerFirstByteTimeoutMs(requestPlan),
      requestPlan,
      promptCache,
      credentialHandle: preparedRuntime.credentialHandle,
    };
    reportRouteDiagnostics(run, sharedEventContext, runtimeTools.definitions.length);
    const missionPlanningFeedback = createMissionPlanningFeedback(run, effectivePlan);
    const checkTerminalResponse = createTerminalResponseGuard(run, {
      validateCompletion: this.deps.validateCompletion,
      closingCheck,
      captureRestorationFeedback,
      missionPlanningFeedback,
      toolCallsAtEntry,
    });
    run.slot = this.getOrCreateAgentSlot({
      agentId: input.agentId,
      providerId: input.providerId,
      modelId: input.modelId,
      systemPrompt: promptPlan.systemPrompt,
      streamOptions,
      tools: activeToolDefinitions,
      toolExecutor,
      turnSignature: input.turnId ?? '',
      sessionId: executionScopeId,
      contextWindow: input.contextWindow,
      contextTokenLimit: input.contextTokenLimit,
      promptPlan,
      initialMessages: input.initialMessages ?? [],
      contextDiagnostic: input.contextDiagnostic,
      signatureTools: runtimeTools.definitions,
      routeCapabilityOverride: routeCapability,
      policyMaxTurns:
        effectivePlan.policy.maxTurns === Number.MAX_SAFE_INTEGER ? undefined : effectivePlan.policy.maxTurns,
      profileMaxTurns: effectivePlan.profileMaxTurns,
      onLoopBudget: (remaining, limit) => {
        turnHandle.providerLoopBudget = { remaining, limit };
      },
      resolveRequestStatus: withToolBudget(
        turnHandle.policyBudget,
        preparedRuntime.approvedExecution
          ? createExecutionStatusTail({
              sessionId: executionScopeId,
              turnHandle,
              independentReviewProfileId:
                preparedRuntime.approvedExecution.investigation?.independentReview.profileId ??
                INDEPENDENT_REVIEW_PROFILE_ID,
              userMessages: () => input.options?.eligibleUserOverrideMessages?.(true) ?? [],
            })
          : undefined,
      ),
      resolveRuntimeFingerprint: () => turnHandle.runtimePlan?.fingerprint ?? effectivePlan.fingerprint,
      beforeTerminalResponse: async (message) => {
        if (input.options?.beforeAcceptingReply?.(false) === false) return { kind: 'user_input' };
        const feedback = await checkTerminalResponse?.(message);
        if (input.options?.beforeAcceptingReply?.(!feedback) === false) return { kind: 'user_input' };
        return feedback;
      },
      beforeRequestMessages: input.options?.beforeProviderRequestMessages,
      onProviderRequestCommitted: input.options?.onProviderRequestCommitted,
      delegates: effectivePlan.profileDelegates,
    });
    const rawUserContent = input.options?.userContent ?? input.content;
    const userMessage: UserMessage = {
      role: 'user',
      content: appendOfflineCaptureNote(rawUserContent, offlineNotice),
      ...(input.options?.userOrigin ? { hostOrigin: input.options.userOrigin } : {}),
      timestamp: nowMs(),
    };
    return {
      activeSlot: run.slot,
      effectivePlan,
      runtimeTools,
      sharedEventContext,
      turnGeneration,
      missionPlanningFeedback,
      userMessage,
    };
  }

  /** Closing review, replay restoration and the completion readiness validator. */
  private installCompletionGuards(run: AgentTurnRun) {
    const { preparedRuntime, turnHandle } = run;
    turnHandle.requiresApprovedGoalClosure = Boolean(preparedRuntime.approvedExecution);
    turnHandle.requiredOutputs = preparedRuntime.approvedExecution?.investigation?.requiredOutputs ?? [];
    const closingReview = createTurnClosingReview(run);
    turnHandle.closingReview = closingReview;
    const captureRestorationFeedback = createCaptureRestorationFeedback(run);
    installCompletionReadinessGaps(
      run,
      this.deps.validateCompletionReadiness,
      closingReview,
      captureRestorationFeedback,
    );
    return { closingCheck: createApprovedGoalClosingCheck(run, closingReview), captureRestorationFeedback };
  }

  /**
   * Rebuild live tool instances over the frozen definitions, choose the injected schemas for the route,
   * and bind deferred activation and the frozen plans to the turn.
   */
  private bindTurnTools(run: AgentTurnRun) {
    const { input, preparedRuntime, turnHandle, executionScopeId, mcpLease, slotKey } = run;
    const { routeCapability } = preparedRuntime;
    const frozenToolAllowlist = [
      ...(preparedRuntime.effectivePlan.skillIntersection ?? preparedRuntime.effectivePlan.toolAllowlist),
    ];
    const liveRuntimeTools = this.deps.tools.resolveRuntimeTools(
      input.agentId,
      frozenToolAllowlist,
      executionScopeId,
      turnHandle,
      input.projectId,
      input.projectRootPath,
      mcpLease?.poolKey ?? null,
      {
        excludeGpuLeaseTools: preparedRuntime.effectivePlan.excludeGpuLeaseTools === true,
        excludeSubagent: preparedRuntime.effectivePlan.excludeSubagent === true,
        accessCeiling: preparedRuntime.effectivePlan.accessCeiling,
        gpuCapabilities: preparedRuntime.effectivePlan.gpuCapabilities,
      },
    );
    if (preparedRuntime.intelligentUi === 'off') liveRuntimeTools.toolMap.delete('present_ui');
    // Preparation freezes the schemas sent to the provider before a staged
    // conversation session has a durable run. Rebuild tool instances here so
    // their closures receive the committed session/run ownership, while keeping
    // the prepared definition set immutable for the request.
    const runtimeTools = {
      definitions: preparedRuntime.runtimeTools.definitions,
      toolMap: liveRuntimeTools.toolMap,
    };
    const allToolSignature = this.deps.tools.createToolSignature(runtimeTools.definitions);
    void this.deps.deferredActivation.resolveActivatedSet(slotKey, allToolSignature);
    const injectedToolDefinitions = preparedRuntime.activeToolDefinitions;
    // native-structured：core 常驻注入，mcp__* 与 extended builtin 默认 deferred；
    // 其它路由不注入工具 schema。
    const activeToolDefinitions =
      routeCapability.toolCallingMode === 'native-structured' ? injectedToolDefinitions : [];
    const activeToolAllowlist = activeToolDefinitions.map((tool) => tool.name);
    const sharedEventContext: AgentEventBridgeContext = {
      agentId: input.agentId,
      runId: input.runId,
      turnId: input.turnId,
      sessionId: executionScopeId,
      profileId: input.profileId,
      providerId: input.providerId,
      modelId: input.modelId,
      toolAllowlist: activeToolAllowlist,
      routeCapability,
    };
    turnHandle.deferredActivation = {
      slotKey,
      allDefinitions: runtimeTools.definitions,
    };
    turnHandle.agentSlotKey = slotKey;
    const effectivePlan = preparedRuntime.effectivePlan;
    turnHandle.runtimePlan = effectivePlan;
    const mission = preparedRuntime.approvedExecution?.investigation?.mission ?? effectivePlan.investigationMission;
    if (mission) turnHandle.subagentBudget.investigationMission = mission;
    return { runtimeTools, activeToolDefinitions, sharedEventContext };
  }

  /** The executor for this turn, with the frozen plan, budget and the permission reviewer. */
  private createTurnToolExecutor(
    run: AgentTurnRun,
    sharedEventContext: AgentEventBridgeContext,
    activeToolDefinitions: ToolDefinition[],
    resolvedTools: Map<string, import('../agent/AgentTool').AgentTool>,
  ): ToolExecutor {
    const { input, preparedRuntime, turnHandle, executionScopeId, mcpLease } = run;
    const { routeCapability, effectivePlan } = preparedRuntime;
    const activeToolAllowlist = activeToolDefinitions.map((tool) => tool.name);
    // native-structured：执行器用 plan 冻结 allowlist；其它路由与注入列表一致。
    const executorAllowlist =
      routeCapability.toolCallingMode === 'native-structured' ? [...effectivePlan.toolAllowlist] : activeToolAllowlist;
    return this.deps.toolExecutors.createToolExecutor(input.agentId, executorAllowlist, executionScopeId, {
      sessionId: executionScopeId,
      runId: input.runId,
      turnId: input.turnId,
      eventContext: sharedEventContext,
      onEvent: input.options?.onEvent,
      projectRootPath: effectivePlan.projectRootPath ?? input.projectRootPath ?? null,
      projectId: effectivePlan.projectId ?? input.projectId ?? null,
      mcpPoolKey: mcpLease?.poolKey ?? null,
      effectivePlan,
      resolvedTools,
      policyBudget: turnHandle.policyBudget,
      ...createTurnPermissionReview(run),
    });
  }

  /** Frozen facts a Task execution records about the turn that runs it. */
  private describeTaskPreparation(run: AgentTurnRun): NonNullable<TurnHandle['taskPreparation']> {
    const { input, preparedRuntime, requestPlan, turnHandle, executionScopeId } = run;
    const capsule = preparedRuntime.effectivePlan.delegationCapsule;
    return {
      sessionId: executionScopeId,
      turnId: turnHandle.turnId,
      runtimeFingerprint: preparedRuntime.effectivePlan.fingerprint,
      profileId: preparedRuntime.effectivePlan.agentId,
      ...(preparedRuntime.effectivePlan.profileProvenance?.sourceHash
        ? { profileSourceHash: preparedRuntime.effectivePlan.profileProvenance.sourceHash }
        : {}),
      ...(preparedRuntime.effectivePlan.profileProvenance
        ? {
            profileSource: {
              scope: preparedRuntime.effectivePlan.profileProvenance.scope,
              path: preparedRuntime.effectivePlan.profileProvenance.sourcePath,
            },
          }
        : {}),
      providerId: requestPlan.providerId,
      modelId: requestPlan.effectiveModelId,
      reasoningLevel: requestPlan.reasoningWire.selection,
      skills: preparedRuntime.promptPlan.segments
        .filter((segment) => segment.kind === 'preloaded-skill')
        .map((segment) => ({
          id: segment.id.replace(/^skill:/, ''),
          hash: segment.sourceHash.replace(/^sha256:/, ''),
        })),
      inputArtifacts: delegatedArtifactReferences(executionScopeId) ?? [],
      selectedTurnCount:
        typeof input.contextDiagnostic?.selectedTurnCount === 'number'
          ? input.contextDiagnostic.selectedTurnCount
          : null,
      ...(capsule ? { capsuleHash: createHash('sha256').update(JSON.stringify(capsule)).digest('hex') } : {}),
      requestsDomainCapability: Object.values(capsule?.domainExtensions ?? {}).some((flags) =>
        Object.values(flags).some(Boolean),
      ),
    };
  }

  /** Only the owning General can move the replay. Capture its entry before the first such call, or record offline status without blocking. */
  private async prepareCaptureRestoration(run: AgentTurnRun): Promise<string | null> {
    const { input, preparedRuntime, turnHandle, executionScopeId } = run;
    const plan = preparedRuntime.effectivePlan;
    const approved = preparedRuntime.approvedExecution;
    const captureScope = approved?.investigation?.captureScope;
    const projectId = input.projectId ?? plan.projectId;
    if (
      !input.sessionId ||
      !projectId ||
      input.agentId !== GENERAL_AGENT_ID ||
      plan.accessCeiling !== 'full' ||
      plan.excludeGpuLeaseTools ||
      plan.delegationCapsule
    ) {
      if (captureScope)
        throw new AppError('GPU_CAPTURE_SCOPE_INVALID', 'approved capture work requires the owning General session.');
      return null;
    }
    if (!captureScope && getGpuTurnBinding(plan)?.identity?.ownerSessionId !== executionScopeId) return null;
    const createController = () => {
      const authority = { sessionId: executionScopeId, projectId, turn: turnHandle };
      return new ApprovedCaptureController({
        ...authority,
        planUri: approved?.offer.plan.uri ?? null,
        planHash: approved?.offer.plan.hash ?? null,
        captureScope,
        host: createApprovedCaptureHost({ ...authority, approved }),
      });
    };
    const initialize = async () => {
      const control = createController();
      await control.initialize();
      turnHandle.captureControl = control;
    };
    let preparing: Promise<void> | undefined;
    turnHandle.prepareCaptureControl = () => (preparing ??= initialize());
    if (!captureScope) return null;
    try {
      await turnHandle.prepareCaptureControl();
      return null;
    } catch (error) {
      if (error instanceof AppError && HARD_CAPTURE_INTEGRITY_CODES.has(error.code)) {
        throw new GpuRecoveryBlockedError(error.code, error.message);
      }
      const code = error instanceof AppError ? error.code : ('GPU_INITIAL_STATE_UNVERIFIED' as const);
      const message = error instanceof Error ? error.message : String(error);
      const offlineControl = createController();
      offlineControl.recordStartupUnavailable({ code, message });
      turnHandle.captureControl = offlineControl;
      return `[Runtime capture status: live replay unavailable (${code}: ${message}). Do not retry unavailable replay actions; inspect saved local session artifacts if applicable, or declare blocked honestly.]`;
    }
  }

  /** Run the prompt, enforce the turn's completion contract, and finalize whatever the outcome. */
  private async promptAgentTurn(run: AgentTurnRun, setup: AgentTurnSetup, output: AgentTurnOutput): Promise<string> {
    const { input, preparedRuntime, turnHandle, executionScopeId } = run;
    const { activeSlot, effectivePlan } = setup;
    const initialMessageCount = activeSlot.agent.messages.length;
    const directTaskOwner = {
      sessionId: input.sessionId,
      turnId: turnHandle.turnId,
      generation: turnHandle.generation,
    };
    let terminalStatus: TerminalStatus = 'complete';
    let completionReceipt: TurnCompletionReceipt | undefined;
    try {
      await activeSlot.agent.prompt(setup.userMessage);
      // A closing review that could not finish ended the loop; the turn fails with its code and the plan stays open.
      const closingFailure = turnHandle.closingReview?.terminalFailure;
      if (closingFailure && !turnHandle.isAborted) throw closingFailure.error;
      if (!turnHandle.isAborted && setup.missionPlanningFeedback())
        throw new AppError('MISSION_PLAN_REQUIRED', 'the planning turn ended without a reviewed plan.');
      await requireDirectTaskSettlement(directTaskOwner, turnHandle.completionDeclaration);
      if (turnHandle.completionDeclaration?.disposition === 'completed' && preparedRuntime.approvedExecution) {
        assertApprovedExecutionCurrent(executionScopeId, input.agentId, preparedRuntime.approvedExecution.offer);
      }
      const completionInput = {
        profileId: input.agentId,
        completionContract: preparedRuntime.approvedExecution?.investigation
          ? ('investigation-report' as const)
          : turnHandle.runtimePlan?.completionContract,
        investigationMission:
          preparedRuntime.approvedExecution?.investigation?.mission ??
          turnHandle.runtimePlan?.investigationMission ??
          undefined,
        verificationTarget: preparedRuntime.approvedExecution?.investigation?.verificationTarget,
        deliverables: preparedRuntime.approvedExecution?.investigation?.deliverables,
        independentReviewProfileId: preparedRuntime.approvedExecution?.investigation?.independentReview.profileId,
        investigationStartedAt: preparedRuntime.approvedExecution?.offer.approvedAt ?? turnHandle.startedAt,
        turnId: turnHandle.turnId,
        sessionId: executionScopeId,
        finalAnswerText: output.canonicalFinalAnswerText,
        disposition: turnHandle.completionDeclaration?.disposition,
        evidenceRefs: turnHandle.completionDeclaration?.evidenceRefs,
        userOverride: turnHandle.completionDeclaration?.userOverride,
        budgetEvidence: completionBudgetEvidence(turnHandle),
      };
      const deliveredReport = await this.deps.validateCompletion(completionInput);
      await recordTerminalReplayRestoration(run);
      completionReceipt = buildTurnCompletionReceipt(
        turnHandle,
        effectivePlan,
        output.canonicalFinalAnswerText,
        deliveredReport,
      );
      return output.responseText;
    } catch (error) {
      terminalStatus = input.options?.signal?.aborted || turnHandle.isAborted ? 'stopped' : 'error';
      if (terminalStatus !== 'stopped') await settleUnfinishedDirectTasks({ ...directTaskOwner, stopped: false });
      if (terminalStatus === 'error' && isExplicitStructuredToolCallingRejection(error)) {
        persistToolCallingRejection(run, error);
      }
      throw error;
    } finally {
      await this.finalizeAgentTurn(run, activeSlot, initialMessageCount, terminalStatus, completionReceipt);
    }
  }

  /** Join an aborted agent, release the subscription, report the terminal context and end the turn. */
  private async finalizeAgentTurn(
    run: AgentTurnRun,
    activeSlot: AgentSlot,
    initialMessageCount: number,
    terminalStatus: TerminalStatus,
    completionReceipt: TurnCompletionReceipt | undefined,
  ): Promise<void> {
    const { input, turnHandle, executionScopeId, slotKey, mcpLease } = run;
    if (turnHandle.isAborted) {
      await activeSlot.agent.abortAndJoin();
    }
    run.unsubscribe?.();
    run.unregisterAgentProducer?.();
    if (run.abortListener && input.options?.signal) {
      input.options.signal.removeEventListener('abort', run.abortListener);
    }
    cancelTurnInteractionRequests(turnHandle.turnId);
    input.terminalContext?.(
      activeSlot.agent.messages.slice(initialMessageCount) as Message[],
      terminalStatus,
      turnHandle.pendingHandoff ?? undefined,
      turnHandle.completionDeclaration,
      terminalStatus === 'complete' ? turnHandle.approvedPlan : null,
      terminalStatus === 'complete' ? completionReceipt : undefined,
    );
    this.deps.slots.flush(activeSlot);
    if (turnHandle.isAborted) {
      await turnHandle.abortAndJoin({ reason: turnHandle.reason ?? 'user_stop' });
    }
    await settleJoinedTurnTaskExecutions({
      sessionId: input.sessionId,
      turnId: turnHandle.turnId,
      generation: turnHandle.generation,
      stopped: turnHandle.isAborted,
      orphaned: turnHandle.isOrphaned,
    });
    if (turnHandle.isOrphaned) {
      // Reserve the key until the orphaned provider/tool loop actually settles.
      this.deps.slots.quarantineSlot(slotKey, activeSlot.agent.activeLoopPromise ?? Promise.resolve());
      this.deps.slots.deleteSlot(slotKey);
    }
    await mcpLease?.release({ discardIfIdle: turnHandle.isOrphaned });
    turnCoordinator.endTurn(turnHandle);
    run.turnEnded = true;
    await dispatchRuntimeHooks('turn.after-end', {
      agentId: input.agentId,
      sessionId: executionScopeId,
      projectRoot: input.projectRootPath ?? undefined,
      payload: { turnId: turnHandle.turnId },
    });
    run.setupCleanupComplete = true;
  }

  /** A failure before finalization completed: unwind whatever setup and subscription acquired. */
  private async cleanupFailedSetup(run: AgentTurnRun): Promise<void> {
    if (run.setupCleanupComplete) return;
    const { input, turnHandle, executionScopeId, slot, slotKey, mcpLease } = run;
    if (run.abortListener && input.options?.signal) {
      input.options.signal.removeEventListener('abort', run.abortListener);
    }
    run.unsubscribe?.();
    run.unregisterAgentProducer?.();
    if (slot?.agent.isStreaming || slot?.agent.activeLoopPromise) {
      try {
        await slot.agent.abortAndJoin();
      } catch {
        // Preserve the setup failure; the turn join below owns orphan detection.
      }
    }
    await turnHandle.abortAndJoin({ reason: turnHandle.reason ?? 'unknown' });
    if (slot) {
      // Setup can create a reusable slot before a later subscription or
      // executor step fails. Keep the slot only when it is not orphaned,
      // but never leave setup messages in the execution cache.
      this.deps.slots.flush(slot);
    }
    if (turnHandle.isOrphaned && slot && slotKey) {
      this.deps.slots.quarantineSlot(slotKey, slot.agent.activeLoopPromise ?? Promise.resolve());
      this.deps.slots.deleteSlot(slotKey);
    }
    await mcpLease?.release({ discardIfIdle: turnHandle.isOrphaned });
    if (!run.turnEnded) {
      turnCoordinator.endTurn(turnHandle);
      run.turnEnded = true;
      await dispatchRuntimeHooks('turn.after-end', {
        agentId: input.agentId,
        sessionId: executionScopeId,
        projectRoot: input.projectRootPath ?? undefined,
        payload: { turnId: turnHandle.turnId },
      });
    }
    run.setupCleanupComplete = true;
  }
}
