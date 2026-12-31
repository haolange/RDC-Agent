/**
 * Shared types for AgentOrchestrator façade and sibling turn services.
 */

import type { AgentAccessCeiling } from '@shared/types/agentManifest';
import type { AgentRole } from '@shared/types/agent';
import type { AgentRouteCapability, AgentEvent } from '@shared/types/agentRuntime';
import type { ConversationTurnControls, ResolvedReasoningSelection } from '@shared/types/modelCapability';
import type { EffectiveModel, ExecutionIdentity, RequestPlan } from '@shared/types/providerCapability';
import type { PreparedTurnContextSummary } from '@shared/types/session';
import type { PromptPlan } from '@shared/types/gpuRuntime';
import type { EffectiveAgentProfile } from '../../settings/agent-manifests/agentRuntimeTypes';
import type { CompiledPromptCache } from '@shared/types/semanticContext';
import type { EffectiveRuntimePlan } from '../EffectiveRuntimePlan';
import type { PendingHandoff, PolicyBudgetState, SubagentBudgetState, TurnHandle } from './TurnCoordinator';
import type { McpConnectionLease } from './McpConnectionCoordinator';
import type { AgentEventBridgeContext } from '../AgentEventBridge';
import type { AttachmentLayer } from '@shared/types/conversation';
import type { SessionAttachmentKind } from '@shared/types/session';
import type { Message, ToolDefinition, UserMessage } from '../core/types';
import type { AgentTool } from '../agent/AgentTool';

export interface FrozenAttachmentManifestEntry {
  material?: import('@shared/types/materialContext').MaterialContext;
  sourceHash?: string;
  attachmentId: string;
  fileName: string;
  filePath: string;
  mimeType: string;
  size: number;
  layer: AttachmentLayer;
  kind: SessionAttachmentKind;
}

export interface AgentTurnContext {
  runId?: string;
  sessionId?: string;
  turnId?: string;
  projectRootPath?: string | null;
  projectId?: string | null;
}

export interface AgentTurnOptions {
  /** A new user message may ask about an earlier run without carrying out approved work. */
  allowInformationalReply?: boolean;
  /**
   * Human-authored text from the selected conversation branch, as verified by its owning entry point. The auto-review
   * and the closing review read intent and the user's original goal from it. Every delegated turn below a root turn
   * carries the root's own function; approvals and grants never travel with it.
   */
  reviewUserMessages?: () => readonly string[];
  /** Verifies a referenced user message id belongs to a human-authored post-approval message on this session. */
  verifyUserOverrideMessage?: (userMessageId: string) => string | null;
  /** Lists eligible post-approval human-authored user messages for turn_complete(dryRun: true). */
  eligibleUserOverrideMessages?: (
    includePending?: boolean,
  ) => Array<{ userMessageId: string; excerpt: string; createdAt: number }>;
  /** Internal callback before model/tool effects; facts come from the prepared runtime. */
  onTaskPreparation?: (preparation: import('@shared/types/taskExecution').TaskExecutionPreparation) => Promise<void>;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
  onEvent?: (event: AgentEvent) => void;
  reasoning?: ResolvedReasoningSelection;
  turnControls?: ConversationTurnControls;
  requestPlan?: RequestPlan;
  requestId?: string;
  userContent?: UserMessage['content'];
  /** Set when the turn's input is a prompt the app sent for a control the person used, not their own words. */
  userOrigin?: 'host-prompt';
  preloadSkillIds?: string[];
  policyBudget?: PolicyBudgetState;
  subagentBudget?: SubagentBudgetState;
  beforeProviderRequestMessages?: () => Promise<{ messages: Message[]; commit?: () => Promise<void> }>;
  /** Let the owning conversation settle input accepted while the model prepared this reply. */
  beforeAcceptingReply?: (settle: boolean) => boolean;
  onProviderRequestCommitted?: (requestId: string) => Promise<void> | void;
}

export interface AgentProfileTurnOptions extends AgentTurnOptions {
  sessionId?: string;
  /** Child-turn model only. Parent session override is never inherited. */
  modelOverride?: { providerId: string; modelId: string } | null;
  /** Durable run that owns user-visible outputs from this turn. */
  runId?: string;
  systemPrompt?: string;
  turnId?: string;
  requestId?: string;
  routeAgentId?: AgentRole;
  /** 当前激活项目根目录，透传到工具执行上下文。 */
  projectRootPath?: string | null;
  /** 当前激活项目 id。 */
  projectId?: string | null;
  promptPlan?: PromptPlan;
  /** Volatile Delegation Capsule segments appended to the child PromptPlan. */
  extraPromptSegments?: import('@shared/types/gpuRuntime').PromptSegment[];
  /** Frozen capsule stored on the child EffectiveRuntimePlan. */
  frozenDelegationCapsule?: import('./delegationCapsule').DelegationCapsule;
  /** Offline children strip gpu at allowlist compile time. */
  excludeGpuLeaseTools?: boolean;
  /** Exact profile snapshot used to build this child turn. */
  effectiveProfile?: EffectiveAgentProfile | null;
  /** Enabled profile ids from the same resolution snapshot. */
  effectiveProfileIds?: string[];
  /** Profiles other agents may hand work to, from the same resolution snapshot. */
  delegableProfileIds?: string[];
  visibleTurnIds?: string[];
  activeBranchId?: string;
  /** Shared parent-child policy lineage; child turns must not reset counters. */
  policyBudget?: PolicyBudgetState;
  subagentBudget?: SubagentBudgetState;
  onTerminalContext?: (result: {
    messages: Message[];
    executionIdentity: ExecutionIdentity;
    status: 'complete' | 'stopped' | 'error';
    selectedTurnCount: number;
    filteredArtifactCount: number;
    approvedPlan?: import('./TurnCoordinator').TurnHandle['approvedPlan'];
    pendingHandoff?: PendingHandoff;
    completionDeclaration?: import('./TurnCoordinator').TurnCompletionDeclaration | null;
    completionReceipt?: import('../agent/TurnCompletionValidator').TurnCompletionReceipt;
  }) => void;
}

export interface ResolvedRuntimeTools {
  definitions: ToolDefinition[];
  toolMap: Map<string, AgentTool>;
}

/** The live turn that owns a session or ephemeral scope, if one is running. */
export interface ActiveTurnLookup {
  getActiveTurn(sessionId?: string | null): TurnHandle | null;
}

export interface RuntimeToolOptions {
  excludeGpuLeaseTools?: boolean;
  excludeSubagent?: boolean;
  accessCeiling?: AgentAccessCeiling;
  gpuCapabilities?: EffectiveRuntimePlan['gpuCapabilities'];
}

/** Builds a turn's runtime tools and their order-free signature (RuntimeToolAssembly). */
export interface RuntimeToolResolver {
  resolveRuntimeTools(
    agentId: AgentRole,
    toolAllowlist: string[],
    sessionId?: string | null,
    turnHandle?: TurnHandle | null,
    projectId?: string | null,
    projectRootPath?: string | null,
    mcpPoolKey?: string | null,
    options?: RuntimeToolOptions,
  ): ResolvedRuntimeTools;
  createToolSignature(tools: ToolDefinition[]): string;
}

export interface PreparedAgentRuntime {
  intelligentUi?: 'off' | 'auto' | 'required';
  /** Canonical prompt finalized before estimation, cache compilation and runtime fingerprinting. */
  promptPlan: PromptPlan;
  runtimeTools: ResolvedRuntimeTools;
  activeToolDefinitions: ToolDefinition[];
  routeCapability: AgentRouteCapability;
  /** Frozen RequestPlan carried directly from turn preparation so sendPrepared never re-plans. */
  requestPlan?: RequestPlan;
  mcpConnectionErrors: string[];
  mcpLease: McpConnectionLease | null;
  credentialHandle: string;
  /** Loads the turn's configured auto-review route when host facts leave a decision to the model. */
  permissionReview: import('./ReviewRoutes').ReviewRouteLoader;
  /** Loads the configured closing review route when an approved execution declares completion. */
  closingReview: import('./ReviewRoutes').ReviewRouteLoader | null;
  promptCache: CompiledPromptCache;
  effectivePlan: EffectiveRuntimePlan;
  /** The approved, hash-verified plan for this execution, if present. */
  approvedExecution?: {
    offer: import('../../sessions/run/executionOffer').ExecutionOffer;
    investigation: import('../../sessions/run/investigationPlanContract').InvestigationPlanContract | null;
  } | null;
}

export interface PreparedAgentTurnContext {
  summary: PreparedTurnContextSummary;
  selectedModelId: string;
  effectiveModel: EffectiveModel;
  toolAllowlist: string[];
  frozenUserContent: UserMessage['content'];
  attachmentManifest: FrozenAttachmentManifestEntry[];
  inlineTokenBudget: number;
  initialMessages: Message[];
  contextDiagnostic: {
    selectedTurnCount: number;
    activeBranchId: string | null;
    filteredArtifactCount: number;
    replayedArtifactCount: number;
    continuationDecisionCounts: Array<{ reason: string; count: number }>;
    compactionState: 'prepared' | 'not-required';
    knowledgeReadRootDiagnostics?: ReadonlyArray<{
      candidate: string;
      reason: string;
      message: string;
    }>;
  };
  runtime: PreparedAgentRuntime;
}

export interface ToolExecutorRuntimeContext {
  reviewPermission?: import('../permissions/PermissionReviewRuntime').PermissionReviewer;
  /** This turn's admission: host facts decide first, the reviewer only what they leave open. */
  admission?: import('../permissions/PermissionAdmission').TurnAdmission;
  sessionId?: string | null;
  runId?: string;
  turnId?: string;
  eventContext?: AgentEventBridgeContext;
  onEvent?: (event: AgentEvent) => void;
  /** 当前激活项目根目录，用于把工具执行 base 对齐到 project root 而非 process.cwd()。 */
  projectRootPath?: string | null;
  /** Exact MCP pool leased by this turn; never resolve tools from a mutable active-project pointer. */
  mcpPoolKey?: string | null;
  /** 当前激活项目 id（审计/事件关联）。 */
  projectId?: string | null;
  /** Turn 冻结的 EffectiveRuntimePlan；Prompt/Executor 共用 planId/fingerprint。 */
  effectivePlan?: EffectiveRuntimePlan;
  /** Pre-resolved live runtime tools for this turn; skips duplicate tool resolution in ToolExecutorFactory. */
  resolvedTools?: Map<string, AgentTool>;
  policyBudget?: PolicyBudgetState;
}

export function countContinuationDecisions(
  decisions: Array<{ reason: string }>,
): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const decision of decisions) counts.set(decision.reason, (counts.get(decision.reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }));
}
