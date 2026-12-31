import { createHash } from 'crypto';
import { AppError } from '@shared/errors/appError';
/**
 * TurnPreparationService — prepareTurnContext (compaction / cache / effectivePlan freeze).
 */

import { agentAccessCeiling } from '@shared/types/agentManifest';
import { charsToTokens } from '@shared/utils/tokens';
import { resolveCompactionThresholdTokens, resolveEffectiveCompactionPercent } from '@shared/utils/contextBudget';
import { nowMs } from '@shared/utils/id';
import { requiredDeliverables } from '@shared/utils/deliverablePolicy';
import { bindGpuTurn, freezeGpuTurnBinding, gpuBindingFingerprint } from '../../gpu-tool/GpuTurnBindings';
import { resolveGpuToolCapabilities } from '../../gpu-tool/GpuToolCapabilities';
import { applyEffectiveTools, approvedExecutionOfferFact } from '../prompt/PromptPlanBuilder';
import { hashScopedResource } from '../../runtime/ScopedResourceResolver';
import { approvedInvestigationContract } from '../../sessions/run/approvedInvestigationContract';
import { planArtifactWriter } from '../../sessions/run/sessionPlanArtifact';
import { approvedExecutionOfferForAgent } from '../../sessions/run/handoffSkills';
import { assertExecutionOfferSkillCompatibility } from '../interactions/handoffSkillCompatibility';
import { assertGpuContextLeaseOwnership, quarantinedGpuContextLease } from '../../gpu-tool/GpuRuntimeContextRegistry';
import { withGpuHostRuntimeEnv } from '../../gpu-tool/withGpuHostRuntimeEnv';
import { gpuCliInvokerService } from '../../gpu-tool/GpuCliInvokerService';
import { turnPreparationWorkerPool } from '../context/TurnPreparationWorkerPool';
import { promptCacheCompiler } from '../prompt/PromptCacheCompiler';
import { requestPlanHeaders } from '../providers/requestPlanWire';
import { applyExecutionLimitFacts } from '../prompt/ExecutionLimitFacts';
import { applyProjectContextFact } from '../prompt/ProjectContextFact';
import { buildEffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import { compileEffectivePolicy } from '../permissions/PolicyCompiler';
import { resolveKnowledgeReadRoots } from '../knowledgeReadRoots';
import { appPathService } from '../../runtime/AppPathService';
import { sessionContextJournal } from '../context/SessionContextJournal';
import { agentRuntimeConfigService } from '../../settings/agent-manifests/AgentRuntimeConfigService';
import { mcpDescriptorHash } from '../../settings/settings-core/McpTrustService';
import { settingsService } from '../../settings/settings-core/SettingsService';
import { composeContext, summarizeComposition } from '../context/contextComposition';
import { agentSlotKey } from './AgentSlotRegistry';
import { resolveExecutionScopeId } from './executionScope';
import { combineActiveSkillAllowlists, isToolAllowedByFrozenAllowlist } from './RuntimeToolPolicy';
import { deferredToolFacts, partitionDeferredTools, preactivateRequiredTools } from './deferredTools';
import { assertClosingReviewRouteReady, createReviewRoutes, type ReviewTurnRoute } from './ReviewRoutes';
import {
  countContinuationDecisions,
  type FrozenAttachmentManifestEntry,
  type PreparedAgentRuntime,
  type PreparedAgentTurnContext,
  type RuntimeToolResolver,
  type ResolvedRuntimeTools,
} from './orchestratorTypes';
import type { AgentModelSettings } from '@shared/types/settings';
import type { PromptPlan } from '@shared/types/gpuRuntime';
import type { GpuCliInvokerSettings } from '@shared/types/settings';
import type { EffectiveAgentProfile } from '../../settings/agent-manifests/agentRuntimeTypes';
import type { ContextUsageBreakdownEntry, PreparedTurnContextSummary } from '@shared/types/session';
import type { EffectiveModel, RequestPlan } from '@shared/types/providerCapability';
import type { ConversationTurnControls } from '@shared/types/modelCapability';
import type { AgentRouteCapability } from '@shared/types/agentRuntime';
import type { AgentRole } from '@shared/types/agent';
import type { AgentMessage, ToolDefinition, UserMessage } from '../core/types';
import type { McpConnectionCoordinator } from './McpConnectionCoordinator';
import type { DeferredToolActivationTracker } from './DeferredToolActivationTracker';

function aggregateMcpDescriptorHash(profile: EffectiveAgentProfile, projectRootPath: string | null): string | null {
  const enabledIds = new Set(profile.mcpServers);
  if (enabledIds.size === 0) return null;
  const hashes = agentRuntimeConfigService
    .listMcpServers(projectRootPath ?? undefined)
    .filter((server) => enabledIds.has(server.id) || enabledIds.has(server.name))
    .map((server) => mcpDescriptorHash(server))
    .sort();
  if (hashes.length === 0) return null;
  return createHash('sha256').update(JSON.stringify(hashes)).digest('hex').slice(0, 24);
}

function resolveSkillIntersection(
  profileSkills: readonly string[],
  toolAllowlist: readonly string[],
  projectRootPath: string | null,
  agentId: AgentRole,
  promptPlan: PromptPlan,
): { intersection: string[] | null; investigationMission: 'debugger' | 'analyzer' | 'optimizer' | null } {
  const skillAllowedLists: string[][] = [];
  let investigationMission: 'debugger' | 'analyzer' | 'optimizer' | null = null;
  for (const skillId of profileSkills) {
    const skill = agentRuntimeConfigService.loadSkill(skillId, projectRootPath ?? undefined, agentId);
    if (!skill) throw new AppError('SKILL_UNAVAILABLE', skillId);
    const frozen = promptPlan.segments.find(
      (segment) => segment.id === 'skill:' + skillId && segment.kind === 'preloaded-skill',
    );
    if (!frozen) throw new AppError('SKILL_NOT_PRELOADED', 'rebuild preparation for ' + skillId);
    if (frozen.sourceHash !== skill.sourceHash)
      throw new AppError('SKILL_SOURCE_CHANGED', 'rebuild preparation for ' + skillId);
    if (skill.investigationMission && investigationMission && skill.investigationMission !== investigationMission) {
      throw new Error('mission_method: preloaded skills declare conflicting investigation-mission values');
    }
    investigationMission = skill.investigationMission ?? investigationMission;
    if (skill.allowedTools.length) {
      skillAllowedLists.push([...skill.allowedTools]);
    }
  }
  return { intersection: combineActiveSkillAllowlists(toolAllowlist, skillAllowedLists), investigationMission };
}

export interface TurnPreparationServiceDeps {
  mcp: McpConnectionCoordinator;
  deferredActivation: DeferredToolActivationTracker;
  tools: RuntimeToolResolver;
}

/** The session's visible history replayed for this request; a request outside a session has none. */
function materializeVisibleHistory(input: {
  sessionId: string | null;
  visibleTurnIds: string[];
  requestPlan: RequestPlan;
  activeBranchId?: string | null;
}): ReturnType<typeof sessionContextJournal.materialize> {
  if (!input.sessionId)
    return {
      messages: [],
      selectedTurnCount: 0,
      replayedArtifactCount: 0,
      filteredArtifactCount: 0,
      artifactDecisions: [],
    };
  return sessionContextJournal.materialize(
    input.sessionId,
    input.visibleTurnIds,
    input.requestPlan,
    input.activeBranchId ?? undefined,
  );
}

/**
 * The context a prepared turn will send, by category. Prompt sections and tool schemas are composed as the request
 * will carry them; the conversation is measured by the preparation worker, which keeps tokenizing off this thread.
 */
function preparedBreakdown(input: {
  promptPlan: PromptPlan;
  activeTools: readonly ToolDefinition[];
  deferredTools: readonly ToolDefinition[];
  messages: readonly AgentMessage[];
  conversationTokens: number;
  freeTokens: number;
}): ContextUsageBreakdownEntry[] {
  const composed = composeContext({
    segments: input.promptPlan.segments,
    tools: input.activeTools,
    conversation: [],
    facts: { deferredTools: deferredToolFacts(input.deferredTools), delegates: [] },
    countText: (text) => charsToTokens(text.length),
  });
  const turns = input.messages.filter((message) => message.role === 'user' && !message.derivedContext).length;
  return [
    ...summarizeComposition(composed, null),
    { id: 'conversation', tokens: input.conversationTokens, count: turns },
    { id: 'free', tokens: input.freeTokens },
  ];
}

interface TurnPreparationInput {
  requestId: string;
  credentialHandle: string;
  turnId: string;
  agentId: AgentRole;
  content: UserMessage['content'];
  frozenUserContent?: UserMessage['content'];
  attachmentManifest?: FrozenAttachmentManifestEntry[];
  inlineTokenBudget?: number;
  imageTokenAdjustment: number;
  providerId: string;
  selectedModelId: string;
  effectiveModel: EffectiveModel;
  routeCapability: AgentRouteCapability;
  requestPlan: RequestPlan;
  turnControls: ConversationTurnControls;
  promptPlan: PromptPlan;
  effectiveProfile: EffectiveAgentProfile;
  effectiveProfileIds: string[];
  /** Profiles other agents may hand work to; the profile's declared delegates are limited to these. */
  delegableProfileIds?: string[];
  toolAllowlist: string[];
  projectRootPath: string | null;
  projectId: string | null;
  sessionId: string | null;
  /** The scope whose GPU lease binds this turn; an isolated child prepares without history but runs on its lease. */
  gpuLeaseSessionId?: string | null;
  visibleTurnIds: string[];
  activeBranchId?: string | null;
  signal?: AbortSignal;
  excludeGpuLeaseTools?: boolean;
  frozenDelegationCapsule?: import('./delegationCapsule').DelegationCapsule;
  subagentDepth?: number;
  inheritedMaxChildDepth?: number;
  excludeSubagent?: boolean;
}

function prepareToolScope(
  input: TurnPreparationInput,
  prompt: PromptPlan,
  compiledPolicy: ReturnType<typeof compileEffectivePolicy>,
  lease: Awaited<ReturnType<typeof freezeTurnGpuBinding>>['lease'],
) {
  const approvedExecution = freezeApprovedExecution(input.sessionId, input.agentId, prompt);
  const approvedExecutionOffer = approvedExecution?.offer ?? null;
  const preloadedSkillIds = prompt.segments
    .filter((segment) => segment.kind === 'preloaded-skill')
    .map((segment) => segment.id.slice('skill:'.length));
  const skills = [
    ...new Set([
      ...input.effectiveProfile.skills,
      ...preloadedSkillIds,
      ...(approvedExecutionOffer?.requiredSkillIds ?? []),
    ]),
  ];
  const profile = { ...input.effectiveProfile, skills };
  const resolvedSkills = resolveSkillIntersection(
    profile.skills,
    input.toolAllowlist,
    input.projectRootPath,
    input.agentId,
    prompt,
  );
  const skillIntersection = resolvedSkills.intersection;
  assertExecutionOfferSkillCompatibility({
    preloadedSkillIds,
    sessionId: input.sessionId,
    agentId: input.agentId,
    tools: input.toolAllowlist,
    intersection: skillIntersection,
    deniedTools: compiledPolicy.deniedTools,
  });
  const preparedToolAllowlist = skillIntersection ?? input.toolAllowlist;
  const orchestratorOnly = approvedExecution !== null && !input.frozenDelegationCapsule;
  const excludeGpuLeaseTools =
    input.excludeGpuLeaseTools === true ||
    (!!input.frozenDelegationCapsule && !input.frozenDelegationCapsule.domainExtensions?.gpu?.requiresLease);
  const accessCeiling = agentAccessCeiling(profile);
  const canUse = (tool: string) =>
    !compiledPolicy.deniedTools.includes(tool) &&
    isToolAllowedByFrozenAllowlist(tool, input.agentId, preparedToolAllowlist);
  const declared = !excludeGpuLeaseTools && profile.tools.includes('gpu') && canUse('gpu');
  const gpuCapabilities = declared
    ? resolveGpuToolCapabilities({
        agentId: input.agentId,
        accessCeiling,
        orchestratorOnly,
        delegated: Boolean(input.frozenDelegationCapsule),
        captureScope: Boolean(approvedExecution?.investigation?.captureScope),
        lease,
      })
    : null;
  if (input.frozenDelegationCapsule) {
    const refs = [...input.frozenDelegationCapsule.inputArtifactRefs, ...input.frozenDelegationCapsule.challengeRefs];
    const missing: string[] = [];
    if (input.frozenDelegationCapsule.domainExtensions?.gpu?.requiresLease && !gpuCapabilities) missing.push('gpu');
    if (!canUse('turn_complete')) missing.push('turn_complete');
    if (
      refs.length &&
      !canUse('artifact_read') &&
      (refs.some((ref) => !ref.startsWith('session://investigation/')) || !canUse('investigation_read'))
    ) {
      missing.push('artifact_read (or investigation_read for Investigation records)');
    }
    if (missing.length)
      throw new AppError(
        'DELEGATION_PREPARATION_CONFLICT',
        `${input.agentId} cannot use ${missing.join(', ')} under the prepared Profile, Skill intersection or policy. Review the declared methods and authorized profile; do not bypass policy or approved Task requirements.`,
      );
  }
  return {
    approvedExecution,
    approvedExecutionOffer,
    profile,
    resolvedSkills,
    skillIntersection,
    preparedToolAllowlist,
    orchestratorOnly,
    excludeGpuLeaseTools,
    accessCeiling,
    gpuCapabilities,
  };
}

export class TurnPreparationService {
  constructor(private readonly deps: TurnPreparationServiceDeps) {}

  private selectTools(
    runtimeTools: ResolvedRuntimeTools,
    slotKey: string,
    intelligentUi: NonNullable<PreparedAgentRuntime['intelligentUi']> = 'auto',
    requiredToolIds: readonly string[],
  ) {
    if (intelligentUi === 'off') {
      runtimeTools.toolMap.delete('present_ui');
      runtimeTools.definitions = runtimeTools.definitions.filter((t) => t.name !== 'present_ui');
    } else if (intelligentUi === 'required') {
      runtimeTools.definitions = runtimeTools.definitions.map((tool) =>
        tool.name === 'present_ui'
          ? { ...tool, description: 'Required for your final answer. ' + tool.description }
          : tool,
      );
    }
    const signature = this.deps.tools.createToolSignature(runtimeTools.definitions);
    const activatedDeferredTools = this.deps.deferredActivation.resolveActivatedSet(slotKey, signature);
    if (intelligentUi === 'required' && runtimeTools.toolMap.has('present_ui'))
      activatedDeferredTools.add('present_ui');
    preactivateRequiredTools(runtimeTools.definitions, activatedDeferredTools, requiredToolIds);
    return {
      intelligentUi,
      activatedDeferredTools,
      ...partitionDeferredTools(runtimeTools.definitions, activatedDeferredTools),
    };
  }
  async prepareTurnContext(input: TurnPreparationInput): Promise<PreparedAgentTurnContext> {
    const throwIfCancelled = () => {
      if (input.signal?.aborted) throw new AppError('REQUEST_CANCELLED', 'request preparation was cancelled.');
    };
    throwIfCancelled();
    const materialized = materializeVisibleHistory(input);
    throwIfCancelled();
    // Compile the immutable policy before acquiring any external MCP lease.
    // Invalid policy must not spawn processes or establish network connections.
    const turnSettings = settingsService.snapshot().user;
    const { gpuBinding, lease } = await freezeTurnGpuBinding(input, turnSettings.tooling.gpuCli);
    throwIfCancelled();
    const compiledPolicy = compileEffectivePolicy(input.projectRootPath);
    const prompt = applyExecutionLimitFacts(input.promptPlan, {
      profileMaxTurns: input.effectiveProfile.maxTurns,
      policyMaxTurns: compiledPolicy.maxTurns,
    });
    const effectiveMaxChildDepth = Math.min(compiledPolicy.maxChildDepth, input.inheritedMaxChildDepth ?? Infinity);
    const excludeSubagent = input.excludeSubagent === true || (input.subagentDepth ?? 0) >= effectiveMaxChildDepth;
    const contextCompactionPercent = resolveEffectiveCompactionPercent(
      turnSettings.agentRuntime.context.compactionThresholdPercent,
      compiledPolicy.contextCompactionPercent,
    );
    const {
      approvedExecution,
      approvedExecutionOffer,
      profile,
      resolvedSkills,
      skillIntersection,
      preparedToolAllowlist,
      orchestratorOnly,
      excludeGpuLeaseTools,
      accessCeiling,
      gpuCapabilities,
    } = prepareToolScope(input, prompt, compiledPolicy, lease);
    const acquiredMcp = await this.deps.mcp.acquireConnections(
      input.agentId,
      input.projectRootPath,
      input.effectiveProfile.mcpServers,
      input.projectId,
      input.signal,
    );
    const mcpConnectionErrors = acquiredMcp.errors;
    const mcpLease = acquiredMcp.lease;
    try {
      throwIfCancelled();
      const runtimeTools = this.deps.tools.resolveRuntimeTools(
        input.agentId,
        preparedToolAllowlist,
        input.sessionId,
        undefined,
        input.projectId,
        input.projectRootPath,
        mcpLease?.poolKey ?? null,
        { excludeGpuLeaseTools, excludeSubagent, accessCeiling, gpuCapabilities },
      );
      const executionScopeId = resolveExecutionScopeId(input.sessionId);
      const { intelligentUi, activatedDeferredTools, injected, deferred } = this.selectTools(
        runtimeTools,
        agentSlotKey(executionScopeId, input.agentId),
        turnSettings.agentRuntime.intelligentUi,
        approvedExecutionOffer?.requiredToolIds ?? [],
      );
      const activeToolDefinitions = input.routeCapability.toolCallingMode === 'native-structured' ? injected : [];
      const toolNames = activeToolDefinitions.map((definition) => definition.name);
      const promptPlan = await applyProjectContextFact(applyEffectiveTools(prompt, toolNames), input, toolNames);
      const toolTokens = charsToTokens(JSON.stringify(activeToolDefinitions).length);
      const fixedTokens = promptPlan.totalTokenEstimate + toolTokens;
      const compactionThreshold = resolveCompactionThresholdTokens(
        input.requestPlan.contextBudgetTokens,
        contextCompactionPercent,
      );
      const userTimestamp = nowMs();
      const userMessage: UserMessage = { role: 'user', content: input.content, timestamp: userTimestamp };
      const messageBudget = compactionThreshold - fixedTokens - input.imageTokenAdjustment;
      if (messageBudget <= 0) {
        throw new AppError(
          'PROMPT_OVERHEAD_EXCEEDS_BUDGET',
          'System prompt, skills, and tool schemas exceed the selected model prompt budget.',
        );
      }

      const messages = [...materialized.messages, userMessage];
      const computation = await turnPreparationWorkerPool.run(
        {
          messages,
          messageBudget,
          imageTokenAdjustment: input.imageTokenAdjustment,
        },
        input.signal,
      );
      throwIfCancelled();
      const compactedMessages = computation.compactedMessages;
      const beforeConversationTokens = computation.beforeConversationTokens;
      const afterConversationTokens = computation.afterConversationTokens;
      const uncompactedInputTokens = fixedTokens + beforeConversationTokens;
      const preparedInputTokens = fixedTokens + afterConversationTokens;
      const compactionApplied = computation.compactionApplied;
      const promptCache = promptCacheCompiler.compile({
        promptPlan,
        requestPlan: input.requestPlan,
        tools: activeToolDefinitions,
        affinityScopeId: executionScopeId,
      });
      // Preparation measures the complete input. The execution-owned coordinator
      // validates and compacts at the first provider boundary with a transcript sink.
      const breakdown = preparedBreakdown({
        promptPlan,
        activeTools: activeToolDefinitions,
        deferredTools: deferred,
        messages: compactedMessages,
        conversationTokens:
          computation.classification.summaryTokens +
          computation.classification.conversationTokens +
          input.imageTokenAdjustment,
        freeTokens: Math.max(0, input.requestPlan.contextBudgetTokens - preparedInputTokens),
      });
      const lastPreparedMessage = compactedMessages.at(-1);
      if (
        lastPreparedMessage?.role !== 'user' ||
        JSON.stringify(lastPreparedMessage.content) !== JSON.stringify(input.content)
      ) {
        throw new AppError('CONTEXT_CANNOT_FIT', 'preparation did not preserve the current user message.');
      }
      const initialMessages = compactedMessages.slice(0, -1);
      // prepareTurn 唯一一次解析 settings → 写入 effectivePlan；runAgentTurn/Executor 不得再读。
      const knowledgeResolution = resolveKnowledgeReadRoots({
        userKnowledgePath: appPathService.getUserResourcePaths().knowledgePath,
        projectKnowledgePath: input.projectRootPath
          ? appPathService.getProjectResourcePaths(input.projectRootPath).knowledgePath
          : null,
      });
      const effectivePlan = buildEffectiveRuntimePlan({
        gpuBindingFingerprint: gpuBindingFingerprint(gpuBinding),
        agentId: input.agentId,
        investigationMission: resolvedSkills.investigationMission,
        projectRootPath: input.projectRootPath,
        projectId: input.projectId,
        profile,
        profileProvenance: profile.provenance,
        enabledProfileIds: input.effectiveProfileIds,
        delegableProfileIds: input.delegableProfileIds,
        toolAllowlist: input.toolAllowlist,
        permissionConstraints: turnSettings.agentRuntime.permissions,
        knowledgeReadRoots: knowledgeResolution.roots,
        routeCapability: input.routeCapability,
        requestPlan: input.requestPlan,
        promptPlan,
        policy: compiledPolicy,
        skillIntersection,
        attachmentManifestFingerprint: input.attachmentManifest ? JSON.stringify(input.attachmentManifest) : null,
        visibleToolNames: toolNames,
        activatedDeferredTools,
        mcpDescriptorHash: aggregateMcpDescriptorHash(profile, input.projectRootPath),
        compactionThresholdPercent: turnSettings.agentRuntime.context.compactionThresholdPercent,
        requiredDeliverables: requiredDeliverables(turnSettings.agentRuntime),
        excludeGpuLeaseTools,
        excludeSubagent,
        orchestratorOnly,
        gpuCapabilities,
        delegationCapsule: input.frozenDelegationCapsule ?? null,
      });
      bindGpuTurn(effectivePlan, gpuBinding);
      const summary: PreparedTurnContextSummary = {
        requestId: input.requestId,
        turnId: input.turnId,
        route: {
          providerId: input.providerId,
          adapterId: input.requestPlan.adapterId,
          selectedModelId: input.selectedModelId,
          effectiveModelId: input.requestPlan.effectiveModelId,
          protocol: input.requestPlan.route.protocol,
          catalogRevision: input.requestPlan.catalogRevision,
          routeRevision: input.requestPlan.routeRevision,
          bindingIds: [...input.requestPlan.appliedBindingIds],
        },
        wirePatch: {
          headers: requestPlanHeaders(input.requestPlan),
          body: structuredClone(input.requestPlan.bodyPatch),
        },
        controls: { ...input.turnControls },
        contextMode: input.requestPlan.contextMode,
        preparedInputTokens,
        uncompactedInputTokens,
        promptBudgetTokens: input.requestPlan.contextBudgetTokens,
        contextWindowTokens: input.requestPlan.contextWindowTokens,
        maxOutputTokens: input.requestPlan.maxOutputTokens,
        compactionThresholdTokens: compactionThreshold,
        usagePercent: Math.min(100, Math.round((preparedInputTokens / input.requestPlan.contextBudgetTokens) * 100)),
        breakdown,
        compactionApplied,
        filteredArtifactCount: materialized.filteredArtifactCount,
        continuation: {
          executionFingerprint: input.requestPlan.executionIdentity.fingerprint,
          strategy: input.requestPlan.contextTransitionPlan.strategy,
          replayedArtifactCount: materialized.replayedArtifactCount,
          droppedArtifactCount: materialized.filteredArtifactCount,
          decisionCounts: countContinuationDecisions(materialized.artifactDecisions),
        },
        cache: {
          enabled: promptCache.enabled,
          mode: promptCache.mode,
          keyCarrier: promptCache.keyCarrier,
          breakpointCarrier: promptCache.breakpointCarrier,
          ttl: promptCache.ttl,
          breakpoint: promptCache.breakpoint,
          ...(promptCache.prefixFingerprint ? { keyFingerprint: promptCache.prefixFingerprint } : {}),
          stableTokenEstimate: promptCache.stableTokenEstimate,
          stableSegmentCount: promptCache.stableSegmentIds.length,
          providerReported: promptCache.providerReported,
          reason: promptCache.reason,
        },
        preparedAt: nowMs(),
      };
      return {
        summary,
        selectedModelId: input.selectedModelId,
        effectiveModel: input.effectiveModel,
        toolAllowlist: [...effectivePlan.toolAllowlist],
        frozenUserContent: input.frozenUserContent ?? input.content,
        attachmentManifest: input.attachmentManifest ?? [],
        inlineTokenBudget: input.inlineTokenBudget ?? 0,
        initialMessages,
        contextDiagnostic: {
          selectedTurnCount: materialized.selectedTurnCount,
          activeBranchId: input.activeBranchId ?? null,
          filteredArtifactCount: materialized.filteredArtifactCount,
          replayedArtifactCount: materialized.replayedArtifactCount,
          continuationDecisionCounts: countContinuationDecisions(materialized.artifactDecisions),
          compactionState: compactionApplied ? 'prepared' : 'not-required',
          knowledgeReadRootDiagnostics: knowledgeResolution.diagnostics,
        },
        runtime: {
          promptPlan,
          runtimeTools,
          intelligentUi,
          activeToolDefinitions,
          routeCapability: input.routeCapability,
          requestPlan: input.requestPlan,
          mcpConnectionErrors,
          mcpLease,
          credentialHandle: input.credentialHandle,
          ...(await readyReviewRoutes(turnSettings.agentModels, input, !!approvedExecution)),
          promptCache,
          effectivePlan,
          approvedExecution,
        },
      };
    } catch (error) {
      await mcpLease?.release({ discardIfIdle: true });
      throw error;
    }
  }
}

/**
 * The turn's review routes. An approved execution's own closing review must be able to run before the turn commits;
 * a delegated child closes on its own contract and is not reviewed.
 */
async function readyReviewRoutes(
  agentModels: AgentModelSettings,
  input: ReviewTurnRoute & { frozenDelegationCapsule?: unknown; signal?: AbortSignal },
  approved: boolean,
) {
  const routes = createReviewRoutes(agentModels, input, approved);
  if (routes.closingReview && !input.frozenDelegationCapsule)
    await assertClosingReviewRouteReady(routes.closingReview, input.providerId, input.signal);
  return routes;
}

/**
 * The approved, hash-verified plan this turn executes, if any. The prompt must carry exactly the offer the session
 * holds; otherwise preparation is stale and must be rebuilt.
 */
function freezeApprovedExecution(
  sessionId: string | null | undefined,
  agentId: string,
  promptPlan: PromptPlan,
): PreparedAgentRuntime['approvedExecution'] {
  const offer = approvedExecutionOfferForAgent(sessionId, agentId);
  const offerSegment = promptPlan.segments.find((segment) => segment.id === 'runtime:approved-execution-offer');
  if (
    Boolean(offer) !== Boolean(offerSegment) ||
    (offer && offerSegment?.sourceHash !== hashScopedResource(approvedExecutionOfferFact(offer)))
  ) {
    throw new AppError('APPROVED_PLAN_CHANGED', 'rebuild the prompt and preparation for the current plan.');
  }
  if (!offer || !sessionId) return null;
  return {
    offer: structuredClone(offer),
    investigation: approvedInvestigationContract(
      offer,
      planArtifactWriter.readMarkdown(sessionId, offer.plan.uri, offer.plan.hash).investigation,
    ),
  };
}

/**
 * The turn's GPU binding: the owned lease, or the session's quarantined lease so this turn can run capture_recover on
 * it (every other native path still refuses a quarantined lease).
 */
/** The binding of whichever scope holds the turn's lease; the CLI is a private copy with the host runtime env. */
async function freezeTurnGpuBinding(
  input: { sessionId: string | null; gpuLeaseSessionId?: string | null; projectId: string | null },
  settings: GpuCliInvokerSettings,
) {
  const sessionId = input.gpuLeaseSessionId ?? input.sessionId;
  const projectId = input.projectId;
  const cli = withGpuHostRuntimeEnv(structuredClone(settings));
  const lease =
    assertGpuContextLeaseOwnership({ sessionId, projectId }) ??
    (sessionId && projectId ? quarantinedGpuContextLease({ sessionId, projectId }) : null);
  const catalog = lease ? await gpuCliInvokerService.loadCatalog(cli, true) : null;
  return {
    gpuBinding: freezeGpuTurnBinding(cli, catalog?.tools ?? [], lease),
    lease: !lease ? 'offline' : lease.quarantineReason ? 'quarantined' : lease.delegatedFrom ? 'delegated' : 'owned',
  } as const;
}
