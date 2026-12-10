import { createHash, randomBytes } from 'crypto';
import { DEFAULT_CONTEXT_COMPACTION_PERCENT } from '@shared/types/modelCapability';
import { resolveEffectiveCompactionPercent } from '@shared/utils/contextBudget';
import { isRdcLeaseToolName, stripRdcLeaseToolsFromAllowlist } from '@shared/constants/rdcLeaseTools';
import { expandCanonicalToolToken } from '@shared/constants/agentToolTokens';
import { filterToolsWithinCeiling } from '@shared/constants/toolAccess';
import { agentAccessCeiling, agentCompletionContract, type AgentCompletionContract } from '@shared/types/agentManifest';
import { freezeDelegationCapsule } from './orchestration/delegationCapsule';
import { compileEffectivePolicy } from './permissions/PolicyCompiler';
import type {
  AgentHandoffDefinition,
  AgentManifestDefinition,
  ManifestTextTranslations,
} from '@shared/types/agentManifest';
import type { AgentRouteCapability } from '@shared/types/agentRuntime';
import type { PromptPlan } from '@shared/types/rdcRuntime';
import type { CompiledPolicy } from './permissions/PolicyCompiler';
import type { ResourceProvenance } from '../runtime/scopedResourceTypes';
import type { AgentPermissionSettings } from '@shared/types/settings';
import type { InvestigationDeliverable } from '@shared/types/renderdocInvestigation';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { ToolDefinition } from './core/types';
import type { DelegationCapsule } from './orchestration/delegationCapsule';

export interface FrozenHandoffDefinition {
  agent: string;
  label: string;
  labelTranslations?: ManifestTextTranslations;
  prompt: string;
  promptTranslations?: ManifestTextTranslations;
  send?: boolean;
  surface?: 'turn-end' | 'plan-gate' | 'hidden';
  requiredSkillIds?: readonly string[];
  requiredToolIds?: readonly string[];
}

export interface EffectiveRuntimePlan {
  planId: string;
  fingerprint: string;
  projectRootPath: string | null;
  projectId: string | null;
  /** Provenance of the exact profile resolved before preparation. */
  profileProvenance: ResourceProvenance | null;
  agentId: string;
  /** Frozen profile ceiling. Omitted profiles are `full`. */
  accessCeiling: import('@shared/types/agentManifest').AgentAccessCeiling;
  /** Frozen profile obligation. Omitted profiles are `final-answer`. */
  completionContract: AgentCompletionContract;
  /** Mission declared by a preloaded skill. Null unless the contract is `investigation-report`. */
  investigationMission: 'debugger' | 'analyzer' | 'optimizer' | null;
  /**
   * Deliverables the user's standing choices put on every investigation plan, frozen at preparation. Empty unless the
   * contract is `investigation-report`.
   */
  investigationDeliverables: readonly InvestigationDeliverable[];
  profileSkills: readonly string[];
  profileMaxTurns: number | null;
  /** Exact handoff declarations from the resolved profile. */
  profileHandoffs: readonly FrozenHandoffDefinition[];
  /** Enabled profile ids from the same resolution snapshot. */
  enabledProfileIds: readonly string[];
  /** Frozen effective profile `agents` delegates for subagent authorization. */
  profileDelegates: readonly string[];
  toolAllowlist: readonly string[];
  /**
   * Frozen `∩(skill_i.allowedTools) ∩ toolAllowlist` at prepareTurn.
   * `null` means no skill declared a non-empty allowed-tools set (no narrowing layer).
   */
  skillIntersection: readonly string[] | null;
  /** Names of tools injected into the provider request for this turn. */
  visibleToolNames: readonly string[];
  /** Deferred tools already activated for this turn (serialized ReadonlySet). */
  activatedDeferredTools: readonly string[];
  /** Aggregate hash of enabled MCP descriptors; null when none enabled. */
  mcpDescriptorHash: string | null;
  permissionConstraints: Omit<AgentPermissionSettings, 'mode'>;
  /**
   * Frozen canonical knowledge read roots (realpath, existing real directories only).
   * Not written into persisted permissionConstraints.readableRoots.
   */
  knowledgeReadRoots: readonly string[];
  policy: CompiledPolicy;
  /** Stable hash of CompiledPolicy (independent of sourceFingerprint field naming). */
  policyFingerprint: string;
  /** Frozen min(user compaction percent, policy). */
  contextCompactionPercent: number;
  routeCapability: AgentRouteCapability;
  requestPlanFingerprint: string;
  promptPlanFingerprint: string;
  attachmentManifestFingerprint: string | null;
  /**
   * Offline child plans strip RDC lease tools at compile time.
   * Executor / tool_search must keep denying those ids even if a wildcard remains.
   */
  excludeRdcLeaseTools: boolean;
  /** Frozen depth admission for creating a new child; existing Task management remains available. */
  excludeSubagent: boolean;
  /**
   * Frozen for General's approved Mission execution: it orchestrates only, so replay queries and native operations are
   * denied at call time and go through an executor child; capture lifecycle stays with General.
   */
  orchestratorOnly: boolean;
  /** Frozen Delegation Capsule when this plan was prepared for a subagent child. */
  delegationCapsule: DelegationCapsule | null;
  /** Frozen at plan build; Prompt 与 Executor 共用。 */
  rdcBindingFingerprint?: string;
  createdAt: number;
}

export interface BuildEffectiveRuntimePlanInput {
  rdcBindingFingerprint?: string;
  agentId: string;
  projectRootPath: string | null;
  projectId?: string | null;
  profileProvenance?: ResourceProvenance | null;
  profile?:
    | (Pick<AgentManifestDefinition, 'skills' | 'maxTurns' | 'accessCeiling' | 'completionContract'> & {
        agents?: AgentManifestDefinition['agents'];
        handoffs?: AgentManifestDefinition['handoffs'];
      })
    | null;
  enabledProfileIds?: readonly string[];
  /** Profiles other agents may hand work to; declared delegates outside this set are dropped. */
  delegableProfileIds?: readonly string[];
  profileDelegates?: readonly string[];
  toolAllowlist: readonly string[];
  permissionConstraints: Omit<AgentPermissionSettings, 'mode'>;
  /** Existing real knowledge directories; omitted when empty. Never copied into readableRoots. */
  knowledgeReadRoots?: readonly string[];
  routeCapability: AgentRouteCapability;
  requestPlan: Pick<RequestPlan, 'executionIdentity'> | { executionIdentity: { fingerprint: string } };
  promptPlan: Pick<PromptPlan, 'systemPrompt'> | { systemPrompt: string };
  /** Resolved from a preloaded skill when the profile contract is investigation-report. */
  investigationMission?: 'debugger' | 'analyzer' | 'optimizer' | null;
  /** Deliverables the user's settings require of every investigation; kept only under investigation-report. */
  requiredDeliverables?: readonly InvestigationDeliverable[];
  /** Optional precompiled policy (tests); otherwise load .policy.yml fail-closed. */
  policy?: CompiledPolicy;
  /** Frozen skill ∩ allowlist; omit to leave null (no narrowing). */
  skillIntersection?: readonly string[] | null;
  /** Injected tool names visible to the provider this turn. */
  visibleToolNames?: readonly string[];
  /** Activated deferred tool names (Set or array). */
  activatedDeferredTools?: ReadonlySet<string> | readonly string[];
  /** Aggregate MCP descriptor hash, or null when no MCP servers enabled. */
  mcpDescriptorHash?: string | null;
  /** User-level compaction percent before policy min-merge. */
  compactionThresholdPercent?: number;
  attachmentManifestFingerprint?: string | null;
  /** When true, strip rdc_context / rdc_probe from frozen allowlists. */
  excludeRdcLeaseTools?: boolean;
  excludeSubagent?: boolean;
  orchestratorOnly?: boolean;
  /** Structured clone stored on the child plan after capsule freeze. */
  delegationCapsule?: DelegationCapsule | null;
}

export function policyFingerprintOf(policy: CompiledPolicy): string {
  return stableHash([
    policy.deniedTools,
    policy.approvalFloorByTool,
    policy.approval,
    policy.maxTurns,
    policy.maxToolCalls,
    policy.maxSubagents,
    policy.maxChildDepth,
    policy.maxWallTimeMs,
    policy.contextCompactionPercent,
    policy.sourceFingerprint,
  ]);
}

function stableHash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function freezeStringList(values: readonly string[] | undefined): readonly string[] {
  return Object.freeze([...(values ?? [])]);
}

function serializeActivatedDeferred(value: ReadonlySet<string> | readonly string[] | undefined): readonly string[] {
  if (!value) return Object.freeze([]);
  const list = Array.isArray(value) ? [...value] : [...value];
  list.sort();
  return Object.freeze(list);
}

/**
 * Turn 开始时解析一次：profile skills / tools / permissions / policy / MCP / deferred。
 * Prompt 与 Tool Executor 必须引用同一 planId/fingerprint。
 */
export function buildEffectiveRuntimePlan(input: BuildEffectiveRuntimePlanInput): EffectiveRuntimePlan {
  const { promptPlan, ...rest } = input;
  return composeEffectiveRuntimePlan({ ...rest, promptPlanFingerprint: stableHash([promptPlan.systemPrompt]) });
}

type ComposeEffectiveRuntimePlanInput = Omit<BuildEffectiveRuntimePlanInput, 'promptPlan'> & {
  promptPlanFingerprint: string;
};

/** The profile's completion obligation, frozen with the mission a skill declares and the deliverables it carries. */
function freezeCompletionObligation(
  input: Pick<ComposeEffectiveRuntimePlanInput, 'profile' | 'investigationMission' | 'requiredDeliverables'>,
): Pick<EffectiveRuntimePlan, 'completionContract' | 'investigationMission' | 'investigationDeliverables'> {
  const completionContract = agentCompletionContract(input.profile);
  if (completionContract !== 'investigation-report')
    return { completionContract, investigationMission: null, investigationDeliverables: Object.freeze([]) };
  if (!input.investigationMission) {
    throw new Error(
      'mission_method: investigation-report requires a preloaded skill that declares investigation-mission',
    );
  }
  return {
    completionContract,
    investigationMission: input.investigationMission,
    investigationDeliverables: Object.freeze([...(input.requiredDeliverables ?? [])]),
  };
}

function freezeHandoff(handoff: AgentHandoffDefinition): FrozenHandoffDefinition {
  return Object.freeze({
    agent: handoff.agent,
    label: handoff.label,
    ...(handoff.labelTranslations ? { labelTranslations: Object.freeze({ ...handoff.labelTranslations }) } : {}),
    prompt: handoff.prompt,
    ...(handoff.promptTranslations ? { promptTranslations: Object.freeze({ ...handoff.promptTranslations }) } : {}),
    ...(handoff.send !== undefined ? { send: handoff.send } : {}),
    ...(handoff.surface !== undefined ? { surface: handoff.surface } : {}),
    ...(handoff.requiredSkillIds && handoff.requiredSkillIds.length > 0
      ? { requiredSkillIds: Object.freeze([...handoff.requiredSkillIds]) }
      : {}),
    ...(handoff.requiredToolIds && handoff.requiredToolIds.length > 0
      ? { requiredToolIds: Object.freeze([...handoff.requiredToolIds]) }
      : {}),
  });
}

const KNOWLEDGE_TOOL_IDS = expandCanonicalToolToken('knowledge');

/**
 * Knowledge roots open file reads only for a turn whose tools include Knowledge; others delegate retrieval. An empty
 * allowlist allows every tool (see activeToolNamesForPlan).
 */
function grantsKnowledgeTools(toolAllowlist: readonly string[]): boolean {
  if (toolAllowlist.length === 0) return true;
  return KNOWLEDGE_TOOL_IDS.some((name) =>
    toolAllowlist.some((entry) => entry === name || (entry.endsWith('*') && name.startsWith(entry.slice(0, -1)))),
  );
}

function composeEffectiveRuntimePlan(input: ComposeEffectiveRuntimePlanInput): EffectiveRuntimePlan {
  const policy = input.policy ?? compileEffectivePolicy(input.projectRootPath);
  const permissionConstraints: Omit<AgentPermissionSettings, 'mode'> = {
    readableRoots: [...input.permissionConstraints.readableRoots],
    writableRoots: [...input.permissionConstraints.writableRoots],
    allowedCommandPrefixes: [...input.permissionConstraints.allowedCommandPrefixes],
    deniedCommandPrefixes: [...input.permissionConstraints.deniedCommandPrefixes],
  };
  const profileSkills = freezeStringList(input.profile?.skills ?? []);
  const profileMaxTurns =
    typeof input.profile?.maxTurns === 'number' && input.profile.maxTurns > 0 ? input.profile.maxTurns : null;
  const profileHandoffs = Object.freeze((input.profile?.handoffs ?? []).map(freezeHandoff));
  const enabledProfileIds = freezeStringList(input.enabledProfileIds);
  const declaredDelegates = input.profileDelegates ?? input.profile?.agents ?? [];
  const delegable = input.delegableProfileIds ? new Set(input.delegableProfileIds) : null;
  const profileDelegates = freezeStringList(
    delegable ? declaredDelegates.filter((id) => delegable.has(id)) : declaredDelegates,
  );
  const excludeRdcLeaseTools = input.excludeRdcLeaseTools === true;
  const excludeSubagent = input.excludeSubagent === true;
  const orchestratorOnly = input.orchestratorOnly === true;
  const withoutSubagent = (values: readonly string[]): string[] =>
    excludeSubagent ? values.filter((name) => name.trim().toLowerCase() !== 'subagent') : [...values];
  const ceiling = agentAccessCeiling(input.profile);
  const { completionContract, investigationMission, investigationDeliverables } = freezeCompletionObligation(input);
  const applyCeiling = (values: readonly string[]): readonly string[] => filterToolsWithinCeiling(values, ceiling);
  const rawAllowlist = excludeRdcLeaseTools
    ? stripRdcLeaseToolsFromAllowlist(input.toolAllowlist)
    : input.toolAllowlist;
  const toolAllowlist = freezeStringList(withoutSubagent(applyCeiling(rawAllowlist)));
  const knowledgeReadRoots = freezeStringList(grantsKnowledgeTools(toolAllowlist) ? input.knowledgeReadRoots : []);
  const skillIntersection =
    input.skillIntersection === undefined || input.skillIntersection === null
      ? null
      : freezeStringList(
          withoutSubagent(
            applyCeiling(
              excludeRdcLeaseTools ? stripRdcLeaseToolsFromAllowlist(input.skillIntersection) : input.skillIntersection,
            ),
          ),
        );
  const visibleToolNames = freezeStringList(
    withoutSubagent(
      applyCeiling(
        excludeRdcLeaseTools
          ? stripRdcLeaseToolsFromAllowlist(input.visibleToolNames ?? [])
          : (input.visibleToolNames ?? []),
      ),
    ),
  );
  const delegationCapsule = input.delegationCapsule
    ? freezeDelegationCapsule(structuredClone(input.delegationCapsule))
    : null;
  const activatedDeferredTools = serializeActivatedDeferred(input.activatedDeferredTools);
  const mcpDescriptorHash = input.mcpDescriptorHash ?? null;
  const policyFingerprint = policyFingerprintOf(policy);
  const requestPlanFingerprint = input.requestPlan.executionIdentity.fingerprint;
  const attachmentManifestFingerprint = input.attachmentManifestFingerprint ?? null;
  const contextCompactionPercent = resolveEffectiveCompactionPercent(
    input.compactionThresholdPercent ?? DEFAULT_CONTEXT_COMPACTION_PERCENT,
    policy.contextCompactionPercent,
  );
  const fingerprint = stableHash([
    input.agentId,
    ceiling,
    completionContract,
    investigationMission,
    investigationDeliverables,
    input.projectRootPath,
    input.projectId ?? null,
    input.profileProvenance ?? null,
    profileSkills,
    profileMaxTurns,
    profileHandoffs,
    enabledProfileIds,
    profileDelegates,
    toolAllowlist,
    skillIntersection,
    visibleToolNames,
    activatedDeferredTools,
    mcpDescriptorHash,
    permissionConstraints,
    knowledgeReadRoots,
    policyFingerprint,
    contextCompactionPercent,
    input.routeCapability.toolCallingMode,
    requestPlanFingerprint,
    input.promptPlanFingerprint,
    attachmentManifestFingerprint,
    input.rdcBindingFingerprint ?? null,
    excludeRdcLeaseTools,
    excludeSubagent,
    orchestratorOnly,
    delegationCapsule,
  ]);
  return {
    planId: `plan_${randomBytes(8).toString('hex')}`,
    fingerprint,
    projectRootPath: input.projectRootPath,
    projectId: input.projectId ?? null,
    profileProvenance: input.profileProvenance ?? null,
    agentId: input.agentId,
    accessCeiling: ceiling,
    completionContract,
    investigationMission,
    investigationDeliverables,
    profileSkills,
    profileMaxTurns,
    profileHandoffs,
    enabledProfileIds,
    profileDelegates,
    toolAllowlist,
    skillIntersection,
    visibleToolNames,
    activatedDeferredTools,
    mcpDescriptorHash,
    permissionConstraints,
    knowledgeReadRoots,
    policy,
    policyFingerprint,
    contextCompactionPercent,
    routeCapability: input.routeCapability,
    requestPlanFingerprint,
    promptPlanFingerprint: input.promptPlanFingerprint,
    attachmentManifestFingerprint,
    excludeRdcLeaseTools,
    excludeSubagent,
    orchestratorOnly,
    delegationCapsule,
    rdcBindingFingerprint: input.rdcBindingFingerprint,
    createdAt: Date.now(),
  };
}

/**
 * Rebuild an existing frozen plan for a new RDC identity without re-reading settings or widening authority.
 * The PromptPlan stays frozen for the whole turn, so only the RDC binding can change the fingerprint.
 */
export function rebuildEffectiveRuntimePlan(
  previous: EffectiveRuntimePlan,
  input: { rdcBindingFingerprint: string },
): EffectiveRuntimePlan {
  return composeEffectiveRuntimePlan({
    agentId: previous.agentId,
    projectRootPath: previous.projectRootPath,
    projectId: previous.projectId,
    profileProvenance: previous.profileProvenance,
    profile: {
      skills: [...previous.profileSkills],
      ...(previous.profileMaxTurns !== null ? { maxTurns: previous.profileMaxTurns } : {}),
      accessCeiling: previous.accessCeiling,
      completionContract: previous.completionContract,
      agents: [...previous.profileDelegates],
      handoffs: previous.profileHandoffs.map((handoff) => {
        const { requiredSkillIds, requiredToolIds, ...rest } = handoff;
        return {
          ...rest,
          ...(requiredSkillIds ? { requiredSkillIds: [...requiredSkillIds] } : {}),
          ...(requiredToolIds ? { requiredToolIds: [...requiredToolIds] } : {}),
        };
      }),
    },
    enabledProfileIds: previous.enabledProfileIds,
    profileDelegates: previous.profileDelegates,
    toolAllowlist: previous.toolAllowlist,
    permissionConstraints: previous.permissionConstraints,
    knowledgeReadRoots: previous.knowledgeReadRoots,
    policy: previous.policy,
    routeCapability: previous.routeCapability,
    requestPlan: { executionIdentity: { fingerprint: previous.requestPlanFingerprint } },
    promptPlanFingerprint: previous.promptPlanFingerprint,
    investigationMission: previous.investigationMission,
    requiredDeliverables: previous.investigationDeliverables,
    skillIntersection: previous.skillIntersection,
    visibleToolNames: previous.visibleToolNames,
    activatedDeferredTools: previous.activatedDeferredTools,
    mcpDescriptorHash: previous.mcpDescriptorHash,
    compactionThresholdPercent: previous.contextCompactionPercent,
    attachmentManifestFingerprint: previous.attachmentManifestFingerprint,
    excludeRdcLeaseTools: previous.excludeRdcLeaseTools,
    excludeSubagent: previous.excludeSubagent,
    orchestratorOnly: previous.orchestratorOnly,
    delegationCapsule: previous.delegationCapsule,
    rdcBindingFingerprint: input.rdcBindingFingerprint,
  });
}

export function activeToolNamesForPlan(definitions: readonly ToolDefinition[], plan: EffectiveRuntimePlan): string[] {
  const allow = new Set(plan.toolAllowlist.map((name) => name.trim().toLowerCase()));
  return definitions
    .map((definition) => definition.name)
    .filter((name) => {
      if (plan.excludeRdcLeaseTools && isRdcLeaseToolName(name)) {
        return false;
      }
      if (plan.excludeSubagent && name.trim().toLowerCase() === 'subagent') return false;
      return allow.size === 0 || allow.has(name.trim().toLowerCase());
    });
}
