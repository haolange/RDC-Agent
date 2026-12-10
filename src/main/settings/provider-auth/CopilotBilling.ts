import {
  extractDiscoveredModelIdentity,
  isAdmittedDiscoveredModel,
  normalizeDiscoveredModelMatchKey,
} from '../provider-catalog/DiscoveryAdmission';
import { parseOpenAiReasoningControl } from '../provider-catalog/LiveProviderCatalogParsers';
import type { NamedReasoningLevel, ReasoningControl } from '@shared/types/modelCapability';
import type { ContextTier, EntitlementState, ModelRouteOption } from '@shared/types/providerCapability';
import type { LlmProviderModel } from '@shared/types/settings';
import type { ModelManifest } from '@shared/provider-catalog/modelManifestSchema';
import type { CatalogModelContribution } from '../provider-catalog/effectiveCatalogTypes';

export interface CopilotModelCapabilityMetadata {
  limits: {
    maxPromptTokens?: number;
    maxOutputTokens?: number;
    maxTotalTokens?: number;
  };
  tokenPrices: Record<string, unknown>;
  entitlement?: EntitlementState;
}

/** A model the Copilot manifest lists; the account catalog only overlays facts onto these. */
export type CopilotCatalogMember = Pick<ModelManifest, 'modelId' | 'aliases' | 'label'>;

export interface CopilotCatalogParseResult {
  models: LlmProviderModel[];
  contributions: CatalogModelContribution[];
  billingByModel: Record<string, CopilotModelCapabilityMetadata>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function entitlement(value: unknown): EntitlementState {
  const tier = record(value);
  if (tier.entitlement === 'granted' || tier.entitlement === 'denied' || tier.entitlement === 'unknown') {
    return tier.entitlement;
  }
  for (const key of ['entitled', 'enabled', 'available']) {
    if (tier[key] === true) return 'granted';
    if (tier[key] === false) return 'denied';
  }
  return 'unknown';
}

function explicitCapability(value: unknown): { state: 'supported' | 'unsupported' } | undefined {
  if (value === true) return { state: 'supported' };
  if (value === false) return { state: 'unsupported' };
  return undefined;
}

function parseCopilotReasoningControl(
  efforts: unknown,
  defaultEffort: unknown,
  preferredProtocol: ModelRouteOption['route']['protocol'] | undefined,
): ReasoningControl | undefined {
  if (!Array.isArray(efforts)) return undefined;
  const protocolKind =
    preferredProtocol === 'OpenAICompatibleChatCompletions' ? 'openai-compatible' : 'openai-responses';
  const parsed = parseOpenAiReasoningControl(efforts, defaultEffort, protocolKind);
  if (preferredProtocol !== 'AnthropicMessages' || parsed.kind !== 'levels' || parsed.wireProfile.kind === 'none') {
    return parsed;
  }
  const anthropicLevels = parsed.levels.filter(
    (level): level is Exclude<NamedReasoningLevel, 'minimal'> => level !== 'minimal',
  );
  if (anthropicLevels.length === 0) return parsed;
  const wireLevels = Object.fromEntries(anthropicLevels.map((level) => [level, level]));
  const rawOn = 'on' in parsed.wireProfile ? parsed.wireProfile.on : anthropicLevels[0];
  const on = rawOn === 'minimal' ? anthropicLevels[0] : rawOn;
  const defaultSelection = parsed.defaultSelection === 'minimal' ? anthropicLevels[0] : parsed.defaultSelection;
  return {
    ...parsed,
    levels: anthropicLevels,
    defaultState: parsed.defaultSelection === 'minimal' ? 'unknown' : parsed.defaultState,
    defaultSelection,
    wireProfile: {
      kind: 'anthropic',
      on,
      levels: wireLevels,
      onMode: 'adaptive',
      ...(parsed.supportsOff ? { offMode: 'disabled' as const } : {}),
    },
  };
}

function copilotRouteOptions(endpoints: readonly string[], apiBaseUrl: string): ModelRouteOption[] {
  const protocols = new Set<ModelRouteOption['route']['protocol']>();
  for (const endpoint of endpoints) {
    if (endpoint.includes('/v1/messages')) protocols.add('AnthropicMessages');
    else if (endpoint.includes('/responses')) protocols.add('OpenAIResponses');
    else if (endpoint.includes('/chat/completions')) protocols.add('OpenAICompatibleChatCompletions');
  }
  const normalizedBaseUrl = apiBaseUrl.trim().replace(/\/+$/, '');
  return [...protocols].map((protocol) => ({
    id: protocol,
    route: {
      protocol,
      baseUrl:
        protocol === 'AnthropicMessages' && !normalizedBaseUrl.endsWith('/v1')
          ? `${normalizedBaseUrl}/v1`
          : normalizedBaseUrl,
      source: 'model',
    },
    availability: 'available',
    protocolOwner: protocol === 'AnthropicMessages' ? 'anthropic' : 'openai',
    endpointOwner: 'github',
    authMode: 'account',
  }));
}

function copilotPolicyDenied(entry: Record<string, unknown>): boolean {
  const policy = record(entry.policy);
  const state = typeof policy.state === 'string' ? policy.state.toLowerCase() : '';
  return (
    entry.model_picker_enabled === false ||
    entry.entitled === false ||
    policy.allowed === false ||
    policy.enabled === false ||
    state === 'denied' ||
    state === 'disabled'
  );
}

export function parseCopilotBillingTiers(billing: unknown): ContextTier[] {
  const metadata = record(billing);
  const limits = record(metadata.limits);
  const tokenPrices = record(metadata.tokenPrices);
  const maxOutputTokens = positiveInteger(limits.maxOutputTokens);
  const liveMaxTotalTokens = positiveInteger(limits.maxTotalTokens);
  const liveMaxPromptTokens = positiveInteger(limits.maxPromptTokens);
  const modelEntitlement =
    metadata.entitlement === 'granted' || metadata.entitlement === 'denied' || metadata.entitlement === 'unknown'
      ? metadata.entitlement
      : undefined;
  const tiers: ContextTier[] = [];
  for (const [id, label] of [
    ['default', 'Default'],
    ['long_context', 'Long context'],
  ] as const) {
    const price = record(tokenPrices[id]);
    const contextMax = positiveInteger(price.context_max) ?? (id === 'default' ? liveMaxPromptTokens : undefined);
    if (!contextMax && !(id === 'default' && liveMaxTotalTokens)) continue;
    const maxTotalTokens =
      id === 'long_context'
        ? contextMax
          ? Math.max(liveMaxTotalTokens ?? 0, contextMax + (maxOutputTokens ?? 0)) || undefined
          : undefined
        : (liveMaxTotalTokens ?? (contextMax && maxOutputTokens ? contextMax + maxOutputTokens : undefined));
    tiers.push({
      id,
      label,
      ...(contextMax ? { maxPromptTokens: contextMax } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(maxTotalTokens ? { maxTotalTokens } : {}),
      activation: { kind: 'implicit' },
      entitlement:
        modelEntitlement === 'denied'
          ? 'denied'
          : Object.keys(price).length > 0
            ? entitlement(price)
            : (modelEntitlement ?? 'granted'),
    });
  }
  return tiers;
}

/** Project only account-advertised context controls; model names never imply a tier. */
export function parseCopilotBillingContribution(
  modelId: string,
  billing: unknown,
): CatalogModelContribution | undefined {
  const contextTiers = parseCopilotBillingTiers(billing);
  if (contextTiers.length === 0) return undefined;
  const longContext = contextTiers.find((tier) => tier.id === 'long_context');
  const fixedMillionContext =
    !longContext &&
    contextTiers.some((tier) => (tier.maxPromptTokens ?? 0) >= 1_000_000 || (tier.maxTotalTokens ?? 0) >= 1_000_000);
  return {
    modelId,
    contextTiers,
    controls: {
      maxContext: longContext
        ? {
            state: 'selectable',
            defaultValue: false,
            entitlement: longContext.entitlement,
            tierId: longContext.id,
            label: 'Max mode',
          }
        : fixedMillionContext
          ? {
              state: 'fixed',
              fixedValue: true,
              entitlement: contextTiers[0].entitlement,
              tierId: contextTiers[0].id,
              label: 'Max mode',
            }
          : { state: 'unsupported', fixedValue: false },
    },
    ...(longContext
      ? {
          executionBindings: [
            {
              id: 'context:copilot-long-context',
              when: { maxContext: true },
              actions: [{ kind: 'client-tier', tierId: longContext.id }],
              entitlement: longContext.entitlement,
            },
          ],
        }
      : {}),
  };
}

function copilotModelReasoning(
  entry: Record<string, unknown>,
  supports: Record<string, unknown>,
  preferredProtocol: ModelRouteOption['route']['protocol'] | undefined,
): ReasoningControl | undefined {
  const efforts =
    entry.supported_reasoning_efforts ??
    supports.reasoning_effort ??
    (preferredProtocol === 'AnthropicMessages' && supports.adaptive_thinking === true
      ? ['low', 'medium', 'high', 'max']
      : undefined);
  return parseCopilotReasoningControl(efforts, entry.default_reasoning_effort, preferredProtocol);
}

function findCatalogMember(
  members: readonly CopilotCatalogMember[],
  identity: { id: string; aliases: readonly string[] },
): CopilotCatalogMember | undefined {
  const keys = new Set([identity.id, ...identity.aliases].map(normalizeDiscoveredModelMatchKey).filter(Boolean));
  return members.find((member) =>
    [member.modelId, ...member.aliases].some((key) => keys.has(normalizeDiscoveredModelMatchKey(key))),
  );
}

/**
 * The account `/models` list decides which manifest models this account can use and overlays their routes, controls
 * and capabilities. Membership and labels stay manifest facts: a row the manifest does not list is dropped.
 */
export function parseCopilotModelCatalog(
  payload: unknown,
  members: readonly CopilotCatalogMember[],
  apiBaseUrl = 'https://api.githubcopilot.com',
): CopilotCatalogParseResult {
  const collection = Array.isArray(record(payload).data) ? (record(payload).data as unknown[]) : [];
  const billingByModel: Record<string, CopilotModelCapabilityMetadata> = {};
  const models: LlmProviderModel[] = [];
  const contributions: CatalogModelContribution[] = [];
  const seen = new Set<string>();
  for (const item of collection) {
    const entry = record(item);
    const discoveredId = typeof entry.id === 'string' ? entry.id.trim() : '';
    const identity = extractDiscoveredModelIdentity(entry);
    const member = identity.id ? findCatalogMember(members, identity) : undefined;
    const capabilities = record(entry.capabilities);
    const capabilityType = typeof capabilities.type === 'string' ? capabilities.type.toLowerCase() : '';
    const supportedEndpoints = Array.isArray(entry.supported_endpoints)
      ? entry.supported_endpoints.filter((value): value is string => typeof value === 'string')
      : [];
    const supportsChatEndpoint = supportedEndpoints.some(
      (endpoint) =>
        endpoint.includes('/chat/completions') || endpoint.includes('/responses') || endpoint.includes('/v1/messages'),
    );
    if (
      !discoveredId ||
      !member ||
      seen.has(member.modelId) ||
      (capabilityType && capabilityType !== 'chat') ||
      !supportsChatEndpoint ||
      !isAdmittedDiscoveredModel(entry)
    )
      continue;
    const id = member.modelId;
    seen.add(id);
    const routeOptions = copilotRouteOptions(supportedEndpoints, apiBaseUrl);
    const preferredProtocol = routeOptions[0]?.route.protocol;
    const supports = record(capabilities.supports);
    const reasoning = copilotModelReasoning(entry, supports, preferredProtocol);
    const toolCalling = explicitCapability(supports.tool_calls);
    const visionInput = explicitCapability(supports.vision);
    const structuredOutput = explicitCapability(supports.structured_outputs);
    const deniedByAccountPolicy = copilotPolicyDenied(entry);
    const unavailableReason = deniedByAccountPolicy
      ? 'This model is disabled by the current Copilot account, plan, client, or organization policy.'
      : undefined;
    models.push({
      id,
      label: member.label,
      enabled: true,
      availability: deniedByAccountPolicy ? 'unavailable' : 'available',
      ...(unavailableReason ? { availabilityReason: unavailableReason } : {}),
    });
    const limits = record(capabilities.limits);
    const maxPromptTokens = positiveInteger(limits.max_prompt_tokens);
    const maxOutputTokens = positiveInteger(limits.max_output_tokens);
    const liveMaxTotalTokens =
      positiveInteger(limits.max_context_window_tokens) ??
      positiveInteger(limits.max_context_window) ??
      positiveInteger(limits.max_total_tokens);
    const maxTotalTokens = liveMaxTotalTokens;
    const contextEntitlement: EntitlementState = deniedByAccountPolicy ? 'denied' : 'granted';
    contributions.push({
      modelId: id,
      availability: deniedByAccountPolicy ? 'unavailable' : 'available',
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(routeOptions.length > 0 ? { routeOptions } : {}),
      ...(routeOptions.length > 0 ? { preferredRouteOptionId: routeOptions[0].id } : {}),
      ...(reasoning ? { controls: { reasoning } } : {}),
      ...(toolCalling ? { toolCalling } : {}),
      ...(visionInput ? { visionInput } : {}),
      ...(structuredOutput ? { structuredOutput } : {}),
    });
    const metadata: CopilotModelCapabilityMetadata = {
      limits: {
        ...(maxPromptTokens ? { maxPromptTokens } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(maxTotalTokens ? { maxTotalTokens } : {}),
      },
      tokenPrices: record(record(entry.billing).token_prices),
      entitlement: contextEntitlement,
    };
    if (parseCopilotBillingTiers(metadata).length > 0) billingByModel[id] = metadata;
  }
  return {
    models,
    contributions,
    billingByModel,
  };
}
