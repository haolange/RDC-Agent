import { AppError } from '@shared/errors/appError';
/**
 * AgentSlotFactory — builds or reuses the per-scope Agent execution cache.
 *
 * The slot is only an execution cache; every turn rehydrates from the canonical
 * session journal passed in as `initialMessages`.
 */

import { charsToTokens } from '@shared/utils/tokens';
import { resolveTurnOutputTokens } from '@shared/utils/contextBudget';
import { Agent } from '../agent/Agent';
import { ErrorRecovery } from '../agent/ErrorRecovery';
import { resolveAgentMaxTurns } from '../agent/ExecutionLimits';
import { convertAgentMessagesToLlm } from '../agent/ContextManager';
import { createExecutionContextManager } from '../context/ExecutionContextWindow';
import { PromptTokenAnchor } from '../context/PromptTokenAnchor';
import { resolveAgentRouteCapability } from '../capabilities/RouteCapabilityResolver';
import { RUNTIME_PERMISSION_TOKEN_RESERVE } from '../permissions/RuntimePermissionContext';
import { runtimePermissionStateService } from '../../runtime/RuntimePermissionStateService';
import { mainThreadHealth } from '../../runtime/mainThreadHealth';
import { requestEnvelopeBuilder, requestSnapshotStore } from '../prompt';
import { summarizeComposition } from '../context/contextComposition';
import { composeSnapshot } from '../context/contextCompositionSnapshot';
import { promptCacheCompiler } from '../prompt/PromptCacheCompiler';
import { configuredRuntimeProvider, encodeAgentModel } from '../providers/ConfiguredRuntimeProvider';
import { resolveEffectiveModel } from '../../settings/provider-catalog/EffectiveModelResolver';
import { recordResponseReceipt } from '../../settings/provider-catalog/ObservedModelEvidence';
import { settingsService } from '../../settings/settings-core/SettingsService';
import { deferredToolFacts, isDeferredToolName } from './deferredTools';
import { agentSlotKey, type AgentSlot, type AgentSlotRegistry, type CommittedSlotRequest } from './AgentSlotRegistry';
import { requireExecutionScopeId } from './executionScope';
import { turnCoordinator } from './TurnCoordinator';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';
import type { AgentMessage, AssistantMessage, Message, StreamOptions, ToolDefinition, Usage } from '../core/types';
import type { TokenizerService } from '../core/TokenizerService';
import type { AgentLoopConfig, ToolExecutor } from '../agent/AgentLoop';
import type { PromptPlan, RequestCompositionFacts } from '@shared/types/rdcRuntime';
import type { AgentRouteCapability } from '@shared/types/agentRuntime';
import type { AgentRole } from '@shared/types/agent';
import type { AgentProfileTurnOptions, RuntimeToolResolver } from './orchestratorTypes';

/** A provider response that actually completed (not a transport/stream error). */
export function isSuccessfulProviderResponse(message: AssistantMessage): boolean {
  return message.stopReason !== 'error';
}

/** Optional provider usage counters, copied only when the provider reported them. */
export function reportedUsageFields(
  usage: Usage,
): Partial<
  Pick<Usage, 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheHitTokens' | 'cacheMissTokens' | 'reasoningTokens'>
> {
  return {
    ...(typeof usage.cacheReadTokens === 'number' ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(typeof usage.cacheWriteTokens === 'number' ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    ...(typeof usage.cacheHitTokens === 'number' ? { cacheHitTokens: usage.cacheHitTokens } : {}),
    ...(typeof usage.cacheMissTokens === 'number' ? { cacheMissTokens: usage.cacheMissTokens } : {}),
    ...(typeof usage.reasoningTokens === 'number' ? { reasoningTokens: usage.reasoningTokens } : {}),
  };
}

/** The usage a completed request stores beside its snapshot: the provider's own counts, never an estimate. */
function completedRequestUsage(usage: Usage) {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...reportedUsageFields(usage),
    estimated: false,
  };
}

export interface AgentSlotFactoryDeps {
  slots: AgentSlotRegistry;
  deferredActivation: DeferredToolActivationTracker;
  tokenizerService: TokenizerService;
  tools: Pick<RuntimeToolResolver, 'createToolSignature'>;
}

export interface AgentSlotRequest {
  agentId: AgentRole;
  providerId: string;
  modelId: string;
  systemPrompt: string;
  streamOptions: StreamOptions;
  tools: ToolDefinition[];
  toolExecutor: ToolExecutor;
  turnSignature: string;
  sessionId: string;
  contextWindow: number | undefined;
  contextTokenLimit: number;
  promptPlan?: PromptPlan;
  initialMessages: Message[];
  contextDiagnostic?: Record<string, unknown>;
  /** Slot cache key tools; defaults to `tools`. Pass every available tool for stable reuse. */
  signatureTools?: ToolDefinition[];
  routeCapabilityOverride?: AgentRouteCapability;
  policyMaxTurns?: number;
  profileMaxTurns?: number | null;
  beforeRequestMessages?: AgentLoopConfig['beforeRequestMessages'];
  beforeTerminalResponse?: AgentLoopConfig['beforeTerminalResponse'];
  onLoopBudget?: AgentLoopConfig['onLoopBudget'];
  resolveRequestStatus?: AgentLoopConfig['resolveRequestStatus'];
  resolveRuntimeFingerprint?: () => string;
  onProviderRequestCommitted?: AgentProfileTurnOptions['onProviderRequestCommitted'];
  /** The Agents this turn may delegate to, recorded with each request for its context report. */
  delegates: readonly string[];
}

interface SlotRequestCaptureInput {
  requestContext: Parameters<NonNullable<AgentLoopConfig['onRequest']>>[0]['context'];
  requestOptions: Parameters<NonNullable<AgentLoopConfig['onRequest']>>[0]['streamOptions'];
  mailboxDeliveries: Parameters<NonNullable<AgentLoopConfig['onRequest']>>[0]['mailboxDeliveries'];
  promptPlan: PromptPlan;
  executionScopeId: string;
  turnSignature: string;
  providerId: string;
  streamOptions: StreamOptions;
  reasoningContract: AgentRouteCapability['reasoningContract'];
  contextDiagnostic: AgentSlotRequest['contextDiagnostic'];
  resolveRuntimeFingerprint?: () => string;
  promptAnchor: PromptTokenAnchor;
  compositionFacts: RequestCompositionFacts;
  countText: (text: string) => number;
}

/** Tool schemas the model could discover but this request did not send, and who its `subagent` tool may call. */
function requestCompositionFacts(
  available: readonly ToolDefinition[],
  sent: readonly ToolDefinition[],
  delegates: readonly string[],
): RequestCompositionFacts {
  const sentNames = new Set(sent.map((tool) => tool.name));
  return {
    deferredTools: deferredToolFacts(
      available.filter((tool) => isDeferredToolName(tool.name) && !sentNames.has(tool.name)),
    ),
    delegates: [...delegates],
  };
}

function writeSlotRequestSnapshot(input: SlotRequestCaptureInput): CommittedSlotRequest {
  const snapshot = mainThreadHealth.track('requestSnapshot.write', () => buildAndWriteSlotRequestSnapshot(input));
  // The usage record measures the request as sent, from the same snapshot its context report reads.
  const breakdown = mainThreadHealth.track('requestSnapshot.compose', () =>
    summarizeComposition(composeSnapshot(snapshot, input.countText), null),
  );
  return { id: snapshot.id, turnKey: input.turnSignature || 'no-turn', breakdown };
}

function buildAndWriteSlotRequestSnapshot(input: SlotRequestCaptureInput) {
  const callIndex = requestSnapshotStore.nextCallIndex(input.executionScopeId, input.turnSignature || undefined);
  const actualSegments = input.requestContext.systemPromptSegments ?? input.promptPlan.segments;
  const snapshot = requestEnvelopeBuilder.build({
    promptPlan: {
      ...input.promptPlan,
      segments: actualSegments,
      systemPrompt: input.requestContext.systemPrompt ?? input.promptPlan.systemPrompt,
      totalTokenEstimate: actualSegments.reduce((sum, segment) => sum + segment.tokenEstimate, 0),
    },
    sessionId: input.executionScopeId,
    turnId: input.turnSignature || undefined,
    callIndex,
    route: {
      providerId: input.providerId,
      modelId: input.requestOptions.requestPlan.effectiveModelId,
      protocol: input.requestOptions.requestPlan.route.protocol,
    },
    requestPlan: input.requestOptions.requestPlan,
    messages: input.requestContext.messages,
    mailboxDeliveries: input.mailboxDeliveries,
    tools: input.requestContext.tools ?? [],
    controls: {
      temperature: input.requestOptions.temperature,
      maxTokens: input.requestOptions.maxTokens,
      topP: input.requestOptions.topP,
      reasoningSelection: input.requestOptions.reasoning?.selection,
      contextDiagnostic: input.contextDiagnostic,
      runtimePermissionContext: input.requestContext.systemPromptSegments?.find(
        (segment) => segment.id === 'runtime:permission',
      ),
      runtimePlanFingerprint: input.resolveRuntimeFingerprint?.(),
    },
    reasoning: input.reasoningContract,
    cache:
      input.requestOptions.promptCache ??
      input.streamOptions.promptCache ??
      promptCacheCompiler.compile({
        promptPlan: input.promptPlan,
        requestPlan: input.requestOptions.requestPlan,
        tools: input.requestContext.tools ?? [],
        affinityScopeId: input.executionScopeId,
      }),
    composition: input.compositionFacts,
  });
  requestSnapshotStore.write(snapshot);
  input.promptAnchor.recordCommittedRequest(snapshot.id, input.requestContext.messages);
  return snapshot;
}

type SlotRequestHandlerInput = Omit<
  SlotRequestCaptureInput,
  'requestContext' | 'requestOptions' | 'mailboxDeliveries' | 'compositionFacts'
> & {
  availableTools: readonly ToolDefinition[];
  delegates: readonly string[];
  requests: AgentSlot['requests'];
  onProviderRequestCommitted?: AgentProfileTurnOptions['onProviderRequestCommitted'];
};

/** Commits each provider request: its snapshot, its composition and the slot's record of it. */
function slotRequestHandler(input: SlotRequestHandlerInput): NonNullable<AgentLoopConfig['onRequest']> {
  const { availableTools, delegates, requests, onProviderRequestCommitted, ...capture } = input;
  return async ({ context: requestContext, streamOptions: requestOptions, mailboxDeliveries }) => {
    const committed = writeSlotRequestSnapshot({
      ...capture,
      requestContext,
      requestOptions,
      mailboxDeliveries,
      compositionFacts: requestCompositionFacts(availableTools, requestContext.tools ?? [], delegates),
    });
    requests.last = committed;
    await onProviderRequestCommitted?.(committed.id);
    return committed.id;
  };
}

function recordSlotResponse(input: {
  requestId: string | undefined;
  message: AssistantMessage;
  providerId: string;
  modelId: string;
  streamOptions: StreamOptions;
  executionScopeId: string;
  turnSignature: string;
  promptAnchor: PromptTokenAnchor;
}): void {
  if (!input.requestId || !isSuccessfulProviderResponse(input.message)) return;
  input.promptAnchor.observeResponseUsage(input.requestId, input.message.usage.inputTokens);
  recordResponseReceipt(
    input.providerId,
    input.modelId,
    settingsService.providerConnections,
    input.streamOptions.requestPlan,
    input.message,
  );
  requestSnapshotStore.complete(
    input.requestId,
    input.executionScopeId,
    input.turnSignature || undefined,
    completedRequestUsage(input.message.usage),
    input.message.execution?.reasoningEvents,
  );
}

function createSlotContextRuntime(input: {
  executionScopeId: string;
  providerId: string;
  modelId: string;
  requestPlan: StreamOptions['requestPlan'];
  credentialHandle?: string;
  requestCompactionThreshold: number;
  resolvedContextTokenLimit: number;
  promptPlan: PromptPlan;
  tokenizerService: TokenizerService;
  getTools: () => ToolDefinition[];
}) {
  const promptOverheadTokens = (): number =>
    input.promptPlan.totalTokenEstimate +
    RUNTIME_PERMISSION_TOKEN_RESERVE +
    charsToTokens(JSON.stringify(input.getTools()).length);
  const promptAnchor = new PromptTokenAnchor({
    estimateMessages: (messages) => contextManager.estimateTokens(messages),
    estimateLlmMessages: (messages) => input.tokenizerService.countMessagesTokens(messages, input.modelId),
    convertToLlm: convertAgentMessagesToLlm,
    estimateOverhead: promptOverheadTokens,
  });
  const routeProvider = settingsService.providerConnections.get(input.providerId);
  const contextManager = createExecutionContextManager({
    sessionId: input.executionScopeId,
    provider: routeProvider,
    model: resolveEffectiveModel(input.providerId, input.modelId, settingsService.providerConnections),
    plan: input.requestPlan,
    credentialHandle: input.credentialHandle,
    requestCompactionThreshold: input.requestCompactionThreshold,
    measureOccupancy: (window) => promptAnchor.predictWindowPromptTokens(window),
    estimateTailTokens: (window, startIndex) => promptAnchor.estimateTailTokens(window, startIndex),
    adoptOccupancy: (window, occupancy) => promptAnchor.adoptWindow(window, occupancy),
    readCaptureFacts: () =>
      turnCoordinator.getActive(input.executionScopeId)?.captureControl?.captureIdentitySnapshot() ?? null,
    config: {
      modelId: input.modelId,
      contextTokenLimit: input.resolvedContextTokenLimit,
      tokenizer: input.tokenizerService,
    },
  });
  return { routeProvider, promptOverheadTokens, promptAnchor, contextManager };
}

type SlotIdentity = Pick<
  AgentSlot,
  'providerId' | 'modelId' | 'systemPrompt' | 'toolSignature' | 'turnSignature' | 'contextTokenLimit'
>;

/** A slot is reused only within the same turn, on the same route, prompt, tools and conversation window. */
function isReusableSlot(existing: AgentSlot | undefined, wanted: SlotIdentity): existing is AgentSlot {
  return (
    existing !== undefined &&
    existing.providerId === wanted.providerId &&
    existing.modelId === wanted.modelId &&
    existing.systemPrompt === wanted.systemPrompt &&
    existing.toolSignature === wanted.toolSignature &&
    existing.turnSignature === wanted.turnSignature &&
    existing.contextTokenLimit === wanted.contextTokenLimit
  );
}

export function createOrReuseAgentSlot(deps: AgentSlotFactoryDeps, request: AgentSlotRequest): AgentSlot {
  const {
    agentId,
    providerId,
    modelId,
    systemPrompt,
    streamOptions,
    tools,
    toolExecutor,
    turnSignature,
    contextWindow,
    contextTokenLimit,
    promptPlan,
    initialMessages,
    contextDiagnostic,
    signatureTools,
    routeCapabilityOverride,
    policyMaxTurns,
    profileMaxTurns,
    beforeRequestMessages,
    beforeTerminalResponse,
    onLoopBudget,
    resolveRequestStatus,
    resolveRuntimeFingerprint,
    onProviderRequestCommitted,
  } = request;
  if (!promptPlan) {
    throw new Error('PromptPlan is required before creating an agent runtime slot.');
  }
  const executionScopeId = requireExecutionScopeId(request.sessionId);
  const slotKey = agentSlotKey(executionScopeId, agentId);
  if (deps.slots.isQuarantined(slotKey)) {
    throw new AppError('AGENT_SLOT_QUARANTINED', `${slotKey} is still owned by an orphaned turn.`);
  }
  const toolSignature = deps.tools.createToolSignature(signatureTools ?? tools);
  const activeContextWindow = contextWindow ?? streamOptions.requestPlan.contextWindowTokens;
  const requestCompactionThreshold = contextTokenLimit;
  const fixedPromptTokens = promptPlan.totalTokenEstimate + charsToTokens(JSON.stringify(tools).length);
  const resolvedContextTokenLimit = requestCompactionThreshold - fixedPromptTokens;
  if (resolvedContextTokenLimit <= 0) {
    throw new AppError(
      'PROMPT_OVERHEAD_EXCEEDS_BUDGET',
      'system prompt and tool schemas leave no conversation budget.',
    );
  }
  const existing = deps.slots.getSlot(slotKey);
  if (existing?.agent.isStreaming) {
    throw new AppError('AGENT_SLOT_BUSY', `${slotKey} has not completed its previous provider loop.`);
  }
  const identity = { providerId, modelId, systemPrompt, toolSignature, turnSignature };
  if (isReusableSlot(existing, { ...identity, contextTokenLimit: resolvedContextTokenLimit })) {
    // Reuse: rehydrate from the canonical history, then swap tools (copy-on-write).
    existing.activatedDeferredTools = deps.deferredActivation.resolveActivatedSet(slotKey, toolSignature);
    deps.slots.rehydrate(existing, initialMessages as AgentMessage[]);
    existing.agent.setTools(tools);
    return existing;
  }

  const agentModel = encodeAgentModel(providerId, modelId, {
    contextWindow: activeContextWindow,
    maxOutputTokens: streamOptions.requestPlan.maxOutputTokens,
  });
  let activeTools: () => ToolDefinition[] = () => tools;
  const { routeProvider, promptOverheadTokens, promptAnchor, contextManager } = createSlotContextRuntime({
    executionScopeId,
    providerId,
    modelId,
    requestPlan: streamOptions.requestPlan,
    credentialHandle: streamOptions.credentialHandle,
    requestCompactionThreshold,
    resolvedContextTokenLimit,
    promptPlan,
    tokenizerService: deps.tokenizerService,
    getTools: () => activeTools(),
  });
  const reasoningContract = (
    routeCapabilityOverride ??
    resolveAgentRouteCapability(
      routeProvider,
      modelId,
      resolveEffectiveModel(providerId, modelId, settingsService.providerConnections),
    )
  ).reasoningContract;

  const errorRecovery = new ErrorRecovery({ primaryModel: agentModel });
  const requests: AgentSlot['requests'] = { last: null };

  const agent: Agent = new Agent({
    initialState: {
      model: agentModel,
      systemPrompt,
      systemPromptSegments: promptPlan.segments,
      tools,
      messages: initialMessages,
    },
    provider: configuredRuntimeProvider,
    resolvePermissionState: () => runtimePermissionStateService.getSnapshot(),
    toolExecutor,
    streamOptions,
    maxTurns: resolveAgentMaxTurns(policyMaxTurns, profileMaxTurns),
    beforeTerminalResponse,
    onLoopBudget,
    resolveRequestStatus,
    transformContext: async (messages, signal, onProgress) => {
      const remaining = requestCompactionThreshold - promptOverheadTokens();
      if (remaining > 0 || !promptAnchor.hasAnchor()) {
        contextManager.setRequestTokenLimit(remaining);
      }
      const result = await contextManager.compress(messages, signal, onProgress);
      promptAnchor.recordTransformResult(result.messages);
      return result;
    },
    errorRecovery,
    resolveMaxTokens: (messages) =>
      resolveTurnOutputTokens({
        contextWindowTokens: streamOptions.requestPlan.contextWindowTokens,
        maxOutputTokens: streamOptions.requestPlan.maxOutputTokens,
        promptTokens: promptAnchor.predictForLlmMessages(messages),
      }),
    onRequest: slotRequestHandler({
      promptPlan,
      executionScopeId,
      turnSignature,
      providerId,
      streamOptions,
      reasoningContract,
      contextDiagnostic,
      resolveRuntimeFingerprint,
      promptAnchor,
      countText: (text) => deps.tokenizerService.countTokens(text, modelId),
      availableTools: signatureTools ?? tools,
      delegates: request.delegates,
      requests,
      onProviderRequestCommitted,
    }),
    onResponse: (requestId, message) =>
      recordSlotResponse({
        requestId,
        message,
        providerId,
        modelId,
        streamOptions,
        executionScopeId,
        turnSignature,
        promptAnchor,
      }),
    beforeRequestMessages,
  });
  activeTools = () => agent.state.tools ?? tools;

  const slot: AgentSlot = {
    agent,
    contextManager,
    providerId,
    modelId,
    systemPrompt,
    toolSignature,
    turnSignature,
    contextTokenLimit: resolvedContextTokenLimit,
    activatedDeferredTools: deps.deferredActivation.resolveActivatedSet(slotKey, toolSignature),
    requests,
  };
  deps.slots.setSlot(slotKey, slot);
  return slot;
}
