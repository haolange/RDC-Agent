import {
  extractDiscoveredModelIdentity,
  isAdmittedDiscoveredModel,
  normalizeDiscoveredModelMatchKey,
} from './DiscoveryAdmission';
import { projectLiveModelObservations, type LiveModelObservation } from './LiveProviderCatalogProjection';
import type { ProviderSurfaceManifest } from '@shared/provider-catalog/catalogManifestSchema';
import type { CatalogModelContribution } from './effectiveCatalogTypes';
import type { CapabilityState } from '@shared/types/providerCapability';
import type { ProviderSurfaceDefinition } from './providerCatalogTypes';
import type { NamedReasoningLevel, OpenAiWireEffort, ReasoningControl } from '@shared/types/modelCapability';
import type { LlmProviderModel, LlmProviderProtocol } from '@shared/types/settings';

export interface GrokBuilderCatalogDiagnostic {
  envelopeKind: 'root-array' | 'models-array' | 'models-map' | 'data-array' | 'items-array' | 'unknown';
  complete: boolean;
  candidateCount: number;
  admittedCount: number;
  filtered: {
    invalidIdentity: number;
    hidden: number;
    unsupportedInApi: number;
  };
}

export interface ParsedLiveCatalog {
  models: LlmProviderModel[];
  contributions: CatalogModelContribution[];
  entitlementContributions?: CatalogModelContribution[];
  diagnostic?: GrokBuilderCatalogDiagnostic;
}

function records(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as Record<string, unknown>;
  const candidates = [root.data, root.models, root.items];
  const values = candidates.find(Array.isArray);
  return Array.isArray(values)
    ? values.filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === 'object')
    : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function capabilityState(value: unknown): CapabilityState {
  if (value === true) return { state: 'supported' };
  if (value === false) return { state: 'unsupported' };
  return { state: 'unknown' };
}

function explicitCapabilityState(value: unknown): CapabilityState | undefined {
  if (value === true) return { state: 'supported' };
  if (value === false) return { state: 'unsupported' };
  return undefined;
}

function modelId(value: Record<string, unknown>): string | undefined {
  return text(value.id) ?? text(value.model) ?? text(value.name);
}

function liveIdentity(
  value: Record<string, unknown>,
  explicitId = modelId(value),
): { id: string; aliases: string[] } | null {
  if (!explicitId) return null;
  const candidate = { ...value, id: explicitId };
  if (!isAdmittedDiscoveredModel(candidate)) return null;
  const identity = extractDiscoveredModelIdentity(candidate);
  return identity.id ? identity : null;
}

function contextTokens(value: Record<string, unknown>): number | undefined {
  const raw = value.context_window ?? value.contextWindow ?? value.context_length;
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function outputTokens(value: Record<string, unknown>): number | undefined {
  const limits = record(value.limits);
  return (
    positiveInteger(value.max_output_tokens) ??
    positiveInteger(value.max_completion_tokens) ??
    positiveInteger(value.maxOutputTokens) ??
    positiveInteger(value.max_output_length) ??
    positiveInteger(limits.max_output_tokens) ??
    positiveInteger(limits.max_completion_tokens) ??
    positiveInteger(limits.maxOutputTokens)
  );
}

function mergeContributions(contributions: CatalogModelContribution[]): CatalogModelContribution[] {
  const byId = new Map<string, CatalogModelContribution>();
  for (const contribution of contributions) {
    const previous = byId.get(contribution.modelId);
    byId.set(
      contribution.modelId,
      previous
        ? {
            ...previous,
            ...contribution,
            aliases: [...new Set([...(previous.aliases ?? []), ...(contribution.aliases ?? [])])],
          }
        : contribution,
    );
  }
  return [...byId.values()].sort((left, right) => left.modelId.localeCompare(right.modelId));
}

function asResult(
  contributions: CatalogModelContribution[],
  entitlementContributions: CatalogModelContribution[] = [],
): ParsedLiveCatalog {
  const sorted = mergeContributions(contributions);
  const entitlements = mergeContributions(entitlementContributions);
  return {
    contributions: sorted,
    ...(entitlements.length > 0 ? { entitlementContributions: entitlements } : {}),
    models: sorted.map((model) => ({
      id: model.modelId,
      label: model.label ?? model.modelId,
      enabled: true,
      ...(model.aliases?.length ? { aliases: [...model.aliases] } : {}),
    })),
  };
}

const REASONING_LEVEL_MAP: Record<string, NamedReasoningLevel | undefined> = {
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

const OPENAI_EFFORT_MAP: Record<NamedReasoningLevel, OpenAiWireEffort> = {
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

function reasoningLevels(values: unknown): NamedReasoningLevel[] {
  if (!Array.isArray(values)) return [];
  const normalized = values.flatMap((value): NamedReasoningLevel[] => {
    const effort =
      typeof value === 'string'
        ? value
        : (text(record(value).effort) ?? text(record(value).id) ?? text(record(value).value));
    const level = effort ? REASONING_LEVEL_MAP[effort.toLowerCase()] : undefined;
    return level ? [level] : [];
  });
  return [...new Set(normalized)];
}

export function parseOpenAiReasoningControl(
  values: unknown,
  defaultValue: unknown,
  protocol: 'openai-responses' | 'openai-compatible' = 'openai-responses',
): ReasoningControl {
  const levels = reasoningLevels(values);
  const declaredValues = Array.isArray(values)
    ? values.map((value) =>
        (typeof value === 'string'
          ? value
          : (text(record(value).effort) ?? text(record(value).id) ?? text(record(value).value) ?? '')
        ).toLowerCase(),
      )
    : [];
  const supportsOff = declaredValues.includes('off') || declaredValues.includes('none');
  if (levels.length === 0) {
    const kind = Array.isArray(values) ? 'none' : 'unknown';
    return {
      kind,
      supportsOff: kind === 'none',
      levels: [],
      defaultSelection: 'off',
      ...(kind === 'none' ? { lockedSelection: 'off' as const } : {}),
      wireProfile: { kind: 'none' },
    };
  }
  const requestedDefault = text(defaultValue)?.toLowerCase();
  const mappedDefault = requestedDefault ? REASONING_LEVEL_MAP[requestedDefault] : undefined;
  const observedDefault =
    supportsOff && (requestedDefault === 'off' || requestedDefault === 'none')
      ? ('off' as const)
      : mappedDefault && levels.includes(mappedDefault)
        ? mappedDefault
        : undefined;
  const defaultSelection = observedDefault ?? levels[0];
  const onSelection = defaultSelection === 'off' ? levels[0] : defaultSelection;
  const wireLevels = Object.fromEntries(levels.map((level) => [level, OPENAI_EFFORT_MAP[level]]));
  return {
    kind: 'levels',
    supportsOff,
    levels,
    defaultState: observedDefault === undefined ? 'unknown' : 'known',
    defaultSelection,
    wireProfile:
      protocol === 'openai-responses'
        ? {
            kind: 'openai-responses',
            on: onSelection,
            levels: wireLevels,
            ...(supportsOff ? { offMode: 'reasoning-none' as const } : {}),
          }
        : {
            kind: 'openai-compatible',
            on: onSelection,
            levels: wireLevels,
            ...(supportsOff ? { offMode: 'reasoning-none' as const } : {}),
          },
  };
}

function strictCatalogRecords(payload: unknown, surfaceLabel: string): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`${surfaceLabel} catalog must be an object envelope.`);
  }
  const root = payload as Record<string, unknown>;
  const values = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : null;
  if (!values) throw new Error(`${surfaceLabel} catalog is missing a data or models array.`);
  return values.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${surfaceLabel} catalog contains a non-object entry.`);
    }
    const entry = value as Record<string, unknown>;
    if (!text(entry.id)) throw new Error(`${surfaceLabel} catalog contains an entry without an id.`);
    return entry;
  });
}

function explicitProtocol(value: Record<string, unknown>): LlmProviderProtocol | undefined {
  const protocol = text(value.protocol)?.toLowerCase();
  const endpoint = text(value.endpoint)?.toLowerCase();
  const api = text(value.api)?.toLowerCase();
  const sdk = text(value.npm)?.toLowerCase();
  const backend = text(value.api_backend)?.toLowerCase();
  const joined = [protocol, endpoint, api, sdk, backend].filter(Boolean).join(' ');
  if (joined.includes('anthropic') || joined.includes('/messages')) return 'AnthropicMessages';
  if (joined.includes('responses') || joined.includes('/responses')) return 'OpenAIResponses';
  if (joined.includes('openai') || joined.includes('chat/completions')) return 'OpenAICompatibleChatCompletions';
  return undefined;
}

function observedReasoning(value: Record<string, unknown>): LiveModelObservation['reasoning'] | undefined {
  const supported =
    value.supports_reasoning === true || value.supports_reasoning_effort === true
      ? true
      : value.supports_reasoning === false || value.supports_reasoning_effort === false
        ? false
        : undefined;
  const efforts = record(value.think_efforts);
  const levels = reasoningLevels(efforts.valid_efforts ?? value.think_efforts ?? value.reasoning_efforts);
  const rawDefault = text(efforts.default_effort ?? value.default_effort ?? value.reasoning_effort)?.toLowerCase();
  const defaultEffort = rawDefault ? REASONING_LEVEL_MAP[rawDefault] : undefined;
  const rawThinkingType = text(value.supports_thinking_type)?.toLowerCase();
  const thinkingType =
    rawThinkingType === 'only' || rawThinkingType === 'optional' || rawThinkingType === 'both'
      ? rawThinkingType
      : undefined;
  if (supported === undefined && levels.length === 0 && !thinkingType) return undefined;
  return {
    ...(supported !== undefined ? { supported } : {}),
    ...(levels.length ? { efforts: levels } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(thinkingType ? { thinkingType } : {}),
  };
}

function observationFromCatalogRow(value: Record<string, unknown>): LiveModelObservation | null {
  const identity = liveIdentity(value);
  if (!identity) return null;
  const toolCalling = explicitCapabilityState(value.supports_tool_call ?? value.supports_tools ?? value.tool_call);
  const visionInput = explicitCapabilityState(value.supports_image ?? value.supports_vision ?? value.image);
  const structuredOutput = explicitCapabilityState(value.supports_structured_output ?? value.structured_output);
  const maxOutputTokens = outputTokens(value);
  return {
    modelId: identity.id,
    ...(identity.aliases.length ? { aliases: identity.aliases } : {}),
    upstreamLabel: text(value.display_name) ?? text(value.label) ?? text(value.name),
    availability: 'available',
    protocol: explicitProtocol(value),
    contextWindowTokens: contextTokens(value),
    contextWindowChoices: Array.isArray(value.context_windows)
      ? value.context_windows.map(positiveInteger).filter((tokens): tokens is number => tokens !== undefined)
      : undefined,
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    reasoning: observedReasoning(value),
    ...(toolCalling ? { toolCalling } : {}),
    ...(visionInput ? { visionInput } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
  };
}

/** Parse only credential-scoped observations; compiled manifests own product identity and controls. */
export function parseKimiCodeCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const observations = strictCatalogRecords(payload, surface.label).flatMap((value) => {
    const observation = observationFromCatalogRow(value);
    return observation ? [observation] : [];
  });
  return asResult(projectLiveModelObservations(surface, observations));
}
/** Account discovery reports availability and windows; structural capabilities remain manifest-owned. */
export function parseChatGptAccountCatalog(
  payload: unknown,
  surface: Pick<ProviderSurfaceManifest, 'models' | 'retiredModelIds'>,
): ParsedLiveCatalog {
  const retired = new Set(surface.retiredModelIds ?? []);
  const root = record(payload);
  const values = Array.isArray(root.models) ? root.models : [];
  return asResult(
    values.flatMap((candidate): CatalogModelContribution[] => {
      const value = record(candidate);
      const id = text(value.slug) ?? text(value.id);
      const identity = liveIdentity(value, id);
      if (
        !id ||
        !identity ||
        retired.has(id.toLowerCase()) ||
        value.supported_in_api === false ||
        (text(value.visibility) && text(value.visibility) !== 'list') ||
        /(?:^|-)pro$/i.test(id) ||
        /(?:auto-review|compaction)/i.test(id)
      )
        return [];
      const definition = surface.models.find((model) => model.modelId === id);
      const maxControl = definition?.controls.maxContext;
      const contextWindow = positiveInteger(value.context_window);
      const maxContextWindow = positiveInteger(value.max_context_window);
      const observedOutputTokens = outputTokens(value);
      const effectiveContextWindow = contextWindow;
      const contextTiers: NonNullable<CatalogModelContribution['contextTiers']> = [
        {
          id: 'default',
          label: 'Codex service limit',
          ...(effectiveContextWindow
            ? { maxPromptTokens: effectiveContextWindow, maxTotalTokens: effectiveContextWindow }
            : {}),
          ...(observedOutputTokens ? { maxOutputTokens: observedOutputTokens } : {}),
          activation: { kind: 'implicit' },
          entitlement: 'granted',
        },
      ];
      if (contextWindow && maxContextWindow && maxContextWindow > contextWindow) {
        contextTiers.push({
          id: 'max',
          label: 'Maximum Codex limit',
          maxPromptTokens: maxContextWindow,
          maxTotalTokens: maxContextWindow,
          ...(observedOutputTokens ? { maxOutputTokens: observedOutputTokens } : {}),
          activation: { kind: 'implicit' },
          entitlement: 'granted',
        });
      }
      return [
        {
          modelId: identity.id,
          aliases: identity.aliases.filter((alias) => !retired.has(alias.toLowerCase())),
          label: definition?.label ?? text(value.display_name) ?? text(value.name) ?? id,
          availability: 'available',
          route: { protocol: 'OpenAIResponses', baseUrl: 'https://chatgpt.com/backend-api/codex', source: 'model' },
          contextTiers,
          ...(contextTiers.length > 1 && maxControl?.state === 'selectable' && maxControl.tierId === 'max'
            ? {
                controls: { maxContext: { ...maxControl, entitlement: 'granted' as const } },
                executionBindings: definition?.executionBindings?.map((binding) =>
                  binding.when.maxContext === true ? { ...binding, entitlement: 'granted' as const } : binding,
                ),
              }
            : {}),
          ...(effectiveContextWindow ? { defaultBudgetTokens: effectiveContextWindow } : {}),
        },
      ];
    }),
  );
}

/** The Anthropic model endpoint is authoritative for account-visible ids, not for undocumented limits. */
export function parseClaudeAccountCatalog(payload: unknown): ParsedLiveCatalog {
  return asResult(
    records(payload).flatMap((value): CatalogModelContribution[] => {
      const identity = liveIdentity(value);
      if (!identity) return [];
      return [
        {
          modelId: identity.id,
          ...(identity.aliases.length > 0 ? { aliases: identity.aliases } : {}),
          label: text(value.display_name) ?? text(value.label) ?? identity.id,
          availability: 'available',
          route: { protocol: 'AnthropicMessages', baseUrl: 'https://api.anthropic.com/v1', source: 'model' },
        },
      ];
    }),
  );
}

/** Parse OpenCode Go observations; the compiled surface owns exact model contracts. */
export function parseOpenCodeGoCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const observations = strictCatalogRecords(payload, surface.label)
    .flatMap((value) => {
      const observation = observationFromCatalogRow(value);
      return observation ? [observation] : [];
    })
    .filter((observation) => isAdmittedDiscoveredModel({ id: observation.modelId }, surface.discovery.admission));
  return asResult(projectLiveModelObservations(surface, observations));
}
function isClinePassCatalogRow(value: Record<string, unknown>, modelId: string): boolean {
  if (modelId.toLowerCase().startsWith('cline-pass/')) return true;
  const entitlement = text(value.entitlement)?.toLowerCase();
  const groups = Array.isArray(value.groups) ? value.groups.map((entry) => text(entry)?.toLowerCase()) : [];
  return (
    entitlement === 'clinepass' ||
    entitlement === 'cline-pass' ||
    groups.includes('clinepass') ||
    groups.includes('cline-pass')
  );
}

/** Prefer `data` from `/ai/cline/models`; keep OpenAI-shaped fixtures working. */
function clineUsageCatalogRecords(payload: unknown): Record<string, unknown>[] {
  return records(payload);
}

function objectRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    : [];
}

/**
 * Live `/ai/cline/recommended-models` now returns `{ recommended: [...] }` with
 * vendor-prefixed ids. Older fixtures still use `clinePass` plus `cline-pass/*`.
 * Prefer the plan bucket when both exist.
 */
function clinePassCatalogRecords(payload: unknown): Record<string, unknown>[] {
  if (!payload || typeof payload !== 'object') return [];
  const root = payload as Record<string, unknown>;
  if (Array.isArray(root.clinePass)) return objectRows(root.clinePass);
  if (Array.isArray(root.recommended)) return objectRows(root.recommended);
  return records(payload).filter((value) => {
    const id = modelId(value);
    return id ? isClinePassCatalogRow(value, id) : false;
  });
}

function clinePassCanonicalObservation(observation: LiveModelObservation): LiveModelObservation {
  const rawId = observation.modelId;
  if (rawId.toLowerCase().startsWith('cline-pass/')) return observation;
  const suffix = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
  return {
    ...observation,
    modelId: `cline-pass/${suffix}`,
    aliases: [...new Set([...(observation.aliases ?? []), rawId])],
  };
}

function matchesClinePassManifest(surface: ProviderSurfaceDefinition, observation: LiveModelObservation): boolean {
  const keys = new Set(
    [observation.modelId, ...(observation.aliases ?? [])].map(normalizeDiscoveredModelMatchKey).filter(Boolean),
  );
  return surface.models.some((model) =>
    [model.modelId, ...model.aliases].map(normalizeDiscoveredModelMatchKey).some((key) => key && keys.has(key)),
  );
}

/** Cline usage/API catalog: admit non-ClinePass models only. */
export function parseClineCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const observations = clineUsageCatalogRecords(payload).flatMap((value) => {
    const observation = observationFromCatalogRow(value);
    if (!observation || isClinePassCatalogRow(value, observation.modelId)) return [];
    return [observation];
  });
  return asResult(projectLiveModelObservations(surface, observations));
}

/** ClinePass plan catalog: admit ClinePass models only through manifest projection. */
export function parseClinePassCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const observations = clinePassCatalogRecords(payload).flatMap((value) => {
    const observation = observationFromCatalogRow(value);
    if (!observation) return [];
    const canonical = clinePassCanonicalObservation(observation);
    if (!matchesClinePassManifest(surface, canonical)) return [];
    // Live rows often set name === id (`cline-pass/...`); drop that so projection keeps manifest labels.
    if (canonical.upstreamLabel?.toLowerCase() === canonical.modelId.toLowerCase()) {
      return [{ ...canonical, upstreamLabel: undefined }];
    }
    return [canonical];
  });
  return asResult(projectLiveModelObservations(surface, observations));
}

/**
 * FreeModel exposes two credential-scoped catalogs on separate hosts. Keep the
 * host/protocol join explicit so a Claude id can never fall through to the
 * OpenAI endpoint (or vice versa).
 */
export function parseFreeModelCatalog(openAiPayload: unknown, claudePayload: unknown): ParsedLiveCatalog {
  const parse = (payload: unknown, kind: 'openai' | 'anthropic'): CatalogModelContribution[] =>
    records(payload).flatMap((value): CatalogModelContribution[] => {
      const identity = liveIdentity(value);
      if (!identity) return [];
      const id = identity.id;
      if (kind === 'openai') {
        const chatRoute = {
          protocol: 'OpenAICompatibleChatCompletions' as const,
          baseUrl: 'https://api.freemodel.dev/v1',
          source: 'model' as const,
        };
        const responsesRoute = {
          protocol: 'OpenAIResponses' as const,
          baseUrl: 'https://api.freemodel.dev/v1',
          source: 'model' as const,
        };
        return [
          {
            modelId: id,
            ...(identity.aliases.length ? { aliases: identity.aliases } : {}),
            label: text(value.name) ?? text(value.display_name) ?? id,
            availability: 'available',
            route: chatRoute,
            routeOptions: [
              {
                id: 'OpenAICompatibleChatCompletions',
                route: chatRoute,
                availability: 'available',
                protocolOwner: 'openai',
                endpointOwner: 'freemodel',
                authMode: 'api-key',
              },
              {
                id: 'OpenAIResponses',
                route: responsesRoute,
                availability: 'unknown',
                protocolOwner: 'openai',
                endpointOwner: 'freemodel',
                authMode: 'api-key',
              },
            ],
          },
        ];
      }
      const route = {
        protocol: 'AnthropicMessages' as const,
        baseUrl: 'https://cc.freemodel.dev/v1',
        source: 'model' as const,
      };
      return [
        {
          modelId: id,
          ...(identity.aliases.length ? { aliases: identity.aliases } : {}),
          label: text(value.name) ?? text(value.display_name) ?? id,
          availability: 'available',
          route,
          routeOptions: [
            {
              id: 'AnthropicMessages',
              route,
              availability: 'available',
              protocolOwner: 'anthropic',
              endpointOwner: 'freemodel',
              authMode: 'api-key',
            },
          ],
        },
      ];
    });
  return asResult([...parse(openAiPayload, 'openai'), ...parse(claudePayload, 'anthropic')]);
}

/** Parse the models visible to the API key minted by OpenRouter PKCE. */
/** Parse account-visible OpenRouter observations without attaching model-specific product controls. */
export function parseOpenRouterAccountCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const observations = strictCatalogRecords(payload, surface.label).flatMap((value): LiveModelObservation[] => {
    const identity = liveIdentity(value);
    if (!identity) return [];
    const supportedParameters = Array.isArray(value.supported_parameters)
      ? value.supported_parameters.map((entry) => text(entry)?.toLowerCase()).filter(Boolean)
      : [];
    const inputModalities = Array.isArray(record(value.architecture).input_modalities)
      ? (record(value.architecture).input_modalities as unknown[])
          .map((entry) => text(entry)?.toLowerCase())
          .filter(Boolean)
      : [];
    const maxOutputTokens = outputTokens(value);
    return [
      {
        modelId: identity.id,
        ...(identity.aliases.length ? { aliases: identity.aliases } : {}),
        upstreamLabel: text(value.name),
        availability: 'available',
        contextWindowTokens: contextTokens(value),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        toolCalling: supportedParameters.includes('tools') ? { state: 'supported' } : { state: 'unknown' },
        visionInput:
          inputModalities.length === 0 ? { state: 'unknown' } : capabilityState(inputModalities.includes('image')),
        structuredOutput:
          supportedParameters.includes('response_format') || supportedParameters.includes('structured_outputs')
            ? { state: 'supported' }
            : { state: 'unknown' },
      },
    ];
  });
  return asResult(projectLiveModelObservations(surface, observations));
}
/** Parse Builder observations; the compiled Grok surface owns identity, route, controls, and bindings. */
export function parseGrokBuilderCatalog(payload: unknown, surface: ProviderSurfaceDefinition): ParsedLiveCatalog {
  const root = record(payload);
  const envelope = (() => {
    if (Array.isArray(payload)) {
      return { kind: 'root-array' as const, candidates: payload };
    }
    for (const key of ['models', 'data', 'items'] as const) {
      const value = root[key];
      if (Array.isArray(value)) {
        return {
          kind: (key + '-array') as 'models-array' | 'data-array' | 'items-array',
          candidates: value,
        };
      }
      if (key === 'models') {
        const modelMap = record(value);
        if (Object.keys(modelMap).length > 0) {
          const candidates = Object.entries(modelMap).map(([id, candidate]) => {
            const wrapper = record(candidate);
            const info = record(wrapper.info);
            if (text(info.id) || text(wrapper.id)) return candidate;
            return Object.keys(info).length > 0 ? { ...wrapper, info: { ...info, id } } : { ...wrapper, id };
          });
          return { kind: 'models-map' as const, candidates };
        }
      }
    }
    return { kind: 'unknown' as const, candidates: [] };
  })();
  const filtered = { invalidIdentity: 0, hidden: 0, unsupportedInApi: 0 };
  const observations = envelope.candidates.flatMap((candidate): LiveModelObservation[] => {
    const wrapper = record(candidate);
    const info = record(wrapper.info);
    const value = Object.keys(info).length > 0 ? info : wrapper;
    if (!modelId(value)) {
      filtered.invalidIdentity += 1;
      return [];
    }
    if (value.hidden === true) {
      filtered.hidden += 1;
      return [];
    }
    if (value.supported_in_api === false) {
      filtered.unsupportedInApi += 1;
      return [];
    }
    const observation = observationFromCatalogRow(value);
    return observation ? [observation] : [];
  });
  const contributions = projectLiveModelObservations(surface, observations);
  return {
    ...asResult(contributions),
    diagnostic: {
      envelopeKind: envelope.kind,
      complete:
        envelope.kind !== 'unknown' &&
        filtered.invalidIdentity === 0 &&
        root.has_more !== true &&
        root.partial !== true &&
        !root.next &&
        !root.next_cursor &&
        !root.next_page_token,
      candidateCount: envelope.candidates.length,
      admittedCount: contributions.length,
      filtered,
    },
  };
}

/** The `/api/show` facts discovery reads for each installed local Ollama model. */
export type OllamaShowPayloads = ReadonlyMap<string, unknown>;

/**
 * Ollama's `think` is an on/off switch. The route contract (`visibilityRequest: ollama-think`) carries the
 * wire, so the control itself has no wire profile; thinking models think unless switched off.
 */
const OLLAMA_THINK_TOGGLE: ReasoningControl = {
  kind: 'toggle',
  supportsOff: true,
  levels: [],
  defaultState: 'known',
  defaultSelection: 'on',
  wireProfile: { kind: 'none' },
};

function ollamaCapability(capabilities: string[] | null, name: string): CapabilityState | undefined {
  if (!capabilities) return undefined;
  return capabilities.includes(name)
    ? { state: 'supported' }
    : { state: 'unsupported', reason: `Ollama reports no "${name}" capability for this model.` };
}

/**
 * Local Ollama: `/api/tags` lists the installed models and `/api/show` states each one's capabilities
 * and trained context length. An installed model is available; its capabilities are the local runtime's
 * own facts. A model whose `/api/show` could not be read keeps unknown capabilities.
 */
export function parseOllamaInstalledModels(
  tagsPayload: unknown,
  showPayloads: OllamaShowPayloads,
  surface: ProviderSurfaceDefinition,
): ParsedLiveCatalog {
  const installed = records(tagsPayload);
  const thinkingModelIds = new Set<string>();
  const observations = installed.flatMap((entry): LiveModelObservation[] => {
    const id = text(entry.name) ?? text(entry.model);
    if (!id) return [];
    const show = record(showPayloads.get(id));
    const capabilities = Array.isArray(show.capabilities)
      ? show.capabilities.filter((value): value is string => typeof value === 'string')
      : null;
    const contextWindowTokens = Object.entries(record(show.model_info))
      .filter(([key]) => key.endsWith('.context_length'))
      .map(([, value]) => positiveInteger(value))
      .find((value): value is number => value !== undefined);
    const toolCalling = ollamaCapability(capabilities, 'tools');
    const visionInput = ollamaCapability(capabilities, 'vision');
    if (capabilities?.includes('thinking')) thinkingModelIds.add(id);
    return [
      {
        modelId: id,
        availability: 'available',
        ...(contextWindowTokens ? { contextWindowTokens } : {}),
        ...(toolCalling ? { toolCalling } : {}),
        ...(visionInput ? { visionInput } : {}),
      },
    ];
  });
  return asResult(
    projectLiveModelObservations(surface, observations).map((contribution) =>
      thinkingModelIds.has(contribution.modelId)
        ? { ...contribution, controls: { ...contribution.controls, reasoning: OLLAMA_THINK_TOGGLE } }
        : contribution,
    ),
  );
}
