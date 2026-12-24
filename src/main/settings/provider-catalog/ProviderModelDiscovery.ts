import { authSchemaResolvesAmbientCredentials } from '@shared/provider-catalog/implementationRegistry';
import {
  getProviderAuthSchemaId,
  getProviderDefaultBaseUrl,
  getProviderRouteHeaders,
  loadProviderSurface,
} from '../../provider-catalog/ProviderCatalogRegistry';
import { resolveProviderConnectionHeaders } from '../provider-auth/ProviderConnectionSchema';
import { resolveGoogleVertexAccessToken } from '../provider-auth/GoogleApplicationCredentials';
import { createAwsBedrockRequestAuthorizer } from '../provider-auth/AwsBedrockCredentials';
import { listSapAiCoreDeployments } from '../provider-auth/SapAiCoreCredentials';
import { ProviderConnectionError, providerConnectionError } from '../provider-auth/providerConnectionErrors';
import {
  appendPath,
  appendQueryParam,
  createTinyAnthropicProbeBody,
  createTinyOpenAiProbeBody,
  getJson,
  parseModelsPayload,
  REQUEST_TIMEOUT_MS,
} from '../provider-auth/providerConnectionHttp';
import {
  buildManagedAliasIndex,
  mergeManagedModelAvailability,
  normalizeCodingPlanModelMatchKey,
  requireManagedModels,
  requireModels,
  selectAvailableCodingPlanModels,
  toStaticModels,
} from '../provider-auth/providerConnectionModelUtils';
import {
  parseGoogleVertexPublisherModels,
  projectBedrockMantleModelRoutes,
  projectGoogleVertexModelRoutes,
  resolveClineCatalogUrl,
  resolveClineCredentialProbeUrl,
  resolveCodingPlanModelsUrl,
  resolveGoogleVertexOpenAiBaseUrl,
  resolveGoogleVertexPublisherModelsUrl,
  resolveVolcengineCodingPlanModelsUrl,
} from '../provider-auth/providerConnectionUrls';
import {
  parseClineCatalog,
  parseClinePassCatalog,
  parseFreeModelCatalog,
  parseKimiCodeCatalog,
  parseOllamaInstalledModels,
  parseOpenCodeGoCatalog,
  parseOpenRouterAccountCatalog,
  type ParsedLiveCatalog,
} from './LiveProviderCatalogParsers';
import {
  parseDeclarativeCatalog,
  resolveDeclarativeDiscoveryUrl,
  toDeclarativeCatalogContributions,
} from './DeclarativeCatalogDiscovery';
import type { CatalogModelContribution } from './effectiveCatalogTypes';
import type { ProviderSurfaceDefinition } from './providerCatalogTypes';
import type { LlmProviderEntry, LlmProviderModel } from '@shared/types/settings';

type ManifestProjectedCatalogParser = (payload: unknown, surface: ProviderSurfaceDefinition) => ParsedLiveCatalog;

const MANIFEST_PROJECTED_CATALOG_PARSERS: Readonly<Record<string, ManifestProjectedCatalogParser>> = {
  'kimi-code-catalog': parseKimiCodeCatalog,
  'opencode-go-catalog': parseOpenCodeGoCatalog,
  'openrouter-catalog': parseOpenRouterAccountCatalog,
  'cline-catalog': parseClineCatalog,
  'cline-pass-catalog': parseClinePassCatalog,
};

interface ModelDiscoveryResult {
  models: LlmProviderModel[];
  contributions?: CatalogModelContribution[];
  entitlementContributions?: CatalogModelContribution[];
  discoveryDiagnostic?: import('@shared/types/settings').LlmProviderConnectionResult['discoveryDiagnostic'];
}

function resolveDiscoveryStrategy(
  protocol: LlmProviderEntry['protocol'],
  discovery: ProviderSurfaceDefinition['discovery']['strategy'],
): string | null {
  if (!discovery) return null;
  const parserId = discovery.kind === 'custom-parser' ? discovery.parserId : undefined;
  if (
    parserId === 'kimi-code-catalog' ||
    parserId === 'openrouter-catalog' ||
    parserId === 'opencode-go-catalog' ||
    parserId === 'cline-catalog' ||
    parserId === 'cline-pass-catalog' ||
    parserId === 'google-vertex-models' ||
    parserId === 'gitlab-duo-direct-access' ||
    parserId === 'sap-ai-core-deployments' ||
    parserId === 'volcengine-coding-plan-models'
  )
    return parserId;
  if (parserId === 'freemodel-catalog') return parserId;
  if (parserId === 'google-ai-studio' || parserId === 'azure-deployment' || parserId === 'ollama-tags') return parserId;
  if (parserId === 'anthropic' || parserId === 'anthropic-candidate-validation')
    return 'anthropic-candidate-validation';
  if (parserId === 'openai-compatible') return 'openai-compatible';
  if (
    protocol === 'OpenAICompatibleChatCompletions' ||
    protocol === 'OpenAIResponses' ||
    protocol === 'OpenRouterChatCompletions'
  ) {
    return 'openai-compatible';
  }
  if (protocol === 'AnthropicMessages') {
    return 'anthropic-candidate-validation';
  }
  if (protocol === 'OllamaOpenAICompatibleChatCompletions') {
    return 'ollama-tags';
  }
  return null;
}

function createDiscoveryHeaders(
  provider: LlmProviderEntry,
  apiKey: string,
  connectionValues: Readonly<Record<string, string>> = {},
): HeadersInit {
  const connectionHeaders = resolveProviderConnectionHeaders(provider.connectionSchema, connectionValues);
  if (provider.authMode === 'local') {
    return connectionHeaders;
  }
  if (provider.protocol === 'AnthropicMessages') {
    return {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      ...getProviderRouteHeaders(provider.id, provider.protocol),
      ...connectionHeaders,
    };
  }
  return {
    Authorization: `Bearer ${apiKey}`,
    ...connectionHeaders,
  };
}

async function validateAnthropicCandidateModels(
  provider: LlmProviderEntry,
  apiKey: string,
  baseUrl: string,
  modelIds: string[],
  managedModels: LlmProviderModel[] = [],
  connectionValues: Readonly<Record<string, string>> = {},
): Promise<LlmProviderModel[]> {
  const validModels: string[] = [];
  const url = appendPath(baseUrl, '/messages');
  const headers = createDiscoveryHeaders(provider, apiKey, connectionValues);
  for (const modelId of modelIds) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: createTinyAnthropicProbeBody(modelId),
      });
      clearTimeout(timeout);
      if (response.ok) {
        validModels.push(modelId);
      }
    } catch {
      // Continue probing the remaining candidates.
    }
  }
  const validatedModels = toStaticModels(validModels);
  return managedModels.length > 0
    ? mergeManagedModelAvailability(managedModels, validatedModels, {
        aliasesByModelId: buildManagedAliasIndex(provider.id),
      })
    : validatedModels;
}

async function validateCodingPlanModels(
  providerId: string,
  apiKey: string,
  baseUrl: string,
  modelIds: string[],
  managedModels: LlmProviderModel[] = [],
): Promise<ModelDiscoveryResult> {
  const modelsUrl = resolveVolcengineCodingPlanModelsUrl(baseUrl);
  const payload = await getJson(modelsUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'RDC-Agent',
    },
  });
  const discoveredModels = parseModelsPayload({ kind: 'custom-parser', parserId: 'openai-compatible' }, payload);
  const availableKeys = new Set(
    discoveredModels.flatMap((model) => [model.id.toLowerCase(), normalizeCodingPlanModelMatchKey(model.id)]),
  );
  const aliasesByModelId = buildManagedAliasIndex(providerId);
  const matchedIds = modelIds.filter((modelId) => {
    const aliases = aliasesByModelId.get(modelId) ?? [];
    return [modelId, ...aliases].some(
      (candidate) =>
        availableKeys.has(candidate.toLowerCase()) || availableKeys.has(normalizeCodingPlanModelMatchKey(candidate)),
    );
  });
  // Prefer full discovered payload for merge so alias/meta reasons stay accurate.
  const validatedModels = matchedIds.length > 0 ? toStaticModels(matchedIds) : discoveredModels;
  if (validatedModels.length === 0) {
    throw providerConnectionError('no-routable-models', 'The provider returned no models the agent can route to.');
  }
  const mergedModels =
    managedModels.length > 0
      ? mergeManagedModelAvailability(managedModels, discoveredModels.length > 0 ? discoveredModels : validatedModels, {
          aliasesByModelId,
        })
      : validatedModels;
  const models = selectAvailableCodingPlanModels(mergedModels);
  const filteredModelCount = mergedModels.length - models.length;
  return {
    models,
    discoveryDiagnostic: {
      status: models.length === 0 ? 'no-supported-models' : 'matched',
      discoveredModelCount: discoveredModels.length,
      matchedModelCount: matchedIds.length,
      filteredModelCount,
    },
  };
}

async function validateAzureCandidateModels(
  apiKey: string,
  baseUrl: string,
  modelIds: string[],
  managedModels: LlmProviderModel[] = [],
): Promise<LlmProviderModel[]> {
  const validModels: string[] = [];
  const chatUrl = appendQueryParam(
    baseUrl.endsWith('/chat/completions') ? baseUrl : appendPath(baseUrl, '/chat/completions'),
    'api-version',
    '2024-10-21',
  );
  for (const modelId of modelIds) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const response = await fetch(chatUrl, {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: createTinyOpenAiProbeBody(modelId),
      });
      clearTimeout(timeout);
      if (response.ok) {
        validModels.push(modelId);
      }
    } catch {
      // Continue probing the remaining candidates.
    }
  }
  const validatedModels = toStaticModels(validModels);
  return managedModels.length > 0 ? mergeManagedModelAvailability(managedModels, validatedModels) : validatedModels;
}

/** The key goes in the header the Interactions adapter sends: one in the URL would outrank a key a gateway injects. */
async function discoverGoogleAiStudioModels(
  providerId: string,
  apiKey: string,
  baseUrl: string,
  managedModels: LlmProviderModel[],
): Promise<LlmProviderModel[]> {
  const payload = await getJson(appendPath(baseUrl, '/models'), {
    method: 'GET',
    headers: { 'x-goog-api-key': apiKey },
  });
  const discoveredModels = requireModels(parseModelsPayload('google-ai-studio', payload));
  return managedModels.length > 0
    ? mergeManagedModelAvailability(managedModels, discoveredModels, {
        aliasesByModelId: buildManagedAliasIndex(providerId),
      })
    : discoveredModels;
}

function discoveryCandidates(provider: LlmProviderEntry, definition: ProviderSurfaceDefinition) {
  if (definition.catalogOwnership === 'user-managed') {
    return { managedModels: [], candidateModelIds: provider.recommendedModels };
  }
  // A managed surface can obtain its entire list from discovery without any static rows.
  if (definition.models.length === 0) {
    return { managedModels: [], candidateModelIds: definition.recommendedModels };
  }
  const managedModels = requireManagedModels(provider.id);
  return { managedModels, candidateModelIds: managedModels.map((model) => model.id) };
}

export async function discoverProviderModels(
  provider: LlmProviderEntry,
  apiKeyDraft: string,
  baseUrlDraft: string,
  connectionValues: Readonly<Record<string, string>> = {},
): Promise<ModelDiscoveryResult> {
  if (provider.authMode === 'account') {
    throw new ProviderConnectionError('Account providers must be tested through the account login flow.');
  }
  const definition = await loadProviderSurface(provider.id);
  if (provider.unavailableReason) {
    throw new ProviderConnectionError(provider.unavailableReason);
  }
  if (!definition) {
    throw providerConnectionError('not-in-catalog', 'The provider is not in the built-in catalog.');
  }
  const { managedModels, candidateModelIds } = discoveryCandidates(provider, definition);
  const authSchemaId = getProviderAuthSchemaId(provider.id);
  const hasCredentialResolver = authSchemaResolvesAmbientCredentials(authSchemaId);
  const apiKey =
    provider.authMode === 'api-key'
      ? authSchemaId === 'google-vertex' && !apiKeyDraft
        ? await resolveGoogleVertexAccessToken(connectionValues.GOOGLE_APPLICATION_CREDENTIALS)
        : apiKeyDraft
      : '';
  if (provider.authMode === 'api-key' && !apiKey && !hasCredentialResolver) {
    throw providerConnectionError('api-key-required', 'An API key is required.');
  }

  const strategy = resolveDiscoveryStrategy(provider.protocol, definition.discovery.strategy);
  if (!strategy) {
    if (managedModels.length > 0) {
      return { models: managedModels };
    }
    throw providerConnectionError('discovery-missing', 'The provider has no model discovery configuration.');
  }
  const baseUrl = (baseUrlDraft || provider.baseUrl || getProviderDefaultBaseUrl(provider.id) || '')
    .trim()
    .replace(/\/+$/, '');
  if (!baseUrl) {
    throw providerConnectionError('base-url-required', 'A base URL is required.');
  }
  if (authSchemaId === 'aws-bedrock') {
    const url = appendPath(baseUrl, '/models');
    const unsignedHeaders = { Accept: 'application/json' };
    const headers = apiKey
      ? { ...unsignedHeaders, Authorization: `Bearer ${apiKey}` }
      : await createAwsBedrockRequestAuthorizer(connectionValues)({
          url,
          method: 'GET',
          headers: unsignedHeaders,
          body: '',
        });
    const payload = await getJson(url, { method: 'GET', headers });
    const models = requireModels(parseModelsPayload({ kind: 'custom-parser', parserId: 'openai-compatible' }, payload));
    return { models, contributions: projectBedrockMantleModelRoutes(models, baseUrl) };
  }
  if (strategy === 'gitlab-duo-direct-access') {
    const { GitLabDirectAccessClient } = await import('gitlab-ai-provider');
    const client = new GitLabDirectAccessClient({
      instanceUrl: baseUrl,
      getHeaders: () => ({
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'RDC-Agent/1.0',
      }),
      featureFlags: {
        duo_agent_platform_agentic_chat: true,
        duo_agent_platform: true,
      },
    });
    await client.getDirectAccessToken();
    return { models: managedModels };
  }
  if (strategy === 'sap-ai-core-deployments') {
    const deployments = await listSapAiCoreDeployments({
      serviceKeyJson: apiKey,
      configuredApiUrl: baseUrl,
      resourceGroup: connectionValues.AICORE_RESOURCE_GROUP,
      scenarioId: provider.protocol === 'SapAiCoreFoundationModels' ? 'foundation-models' : 'orchestration',
    });
    const requestedDeploymentId = connectionValues.AICORE_DEPLOYMENT_ID?.trim();
    const admitted = requestedDeploymentId
      ? deployments.some((deployment) => deployment.id === requestedDeploymentId)
      : deployments.length > 0;
    if (!admitted) {
      throw new ProviderConnectionError(
        requestedDeploymentId
          ? `SAP AI Core deployment ${requestedDeploymentId} is not RUNNING for this route.`
          : 'SAP AI Core returned no RUNNING deployment for this route.',
      );
    }
    return { models: managedModels };
  }
  const manifestProjectedParser = MANIFEST_PROJECTED_CATALOG_PARSERS[strategy];
  if (manifestProjectedParser) {
    const headers =
      strategy === 'kimi-code-catalog'
        ? {
            Authorization: 'Bearer ' + apiKey,
            'User-Agent': 'RDC-Agent',
            ...resolveProviderConnectionHeaders(provider.connectionSchema, connectionValues),
          }
        : createDiscoveryHeaders(provider, apiKey, connectionValues);
    // Cline catalog list endpoints are public; probe /users/me so fake keys fail closed.
    if (strategy === 'cline-catalog' || strategy === 'cline-pass-catalog') {
      await getJson(resolveClineCredentialProbeUrl(baseUrl), { method: 'GET', headers });
    }
    const url =
      strategy === 'kimi-code-catalog'
        ? resolveCodingPlanModelsUrl(baseUrl)
        : strategy === 'cline-catalog'
          ? resolveClineCatalogUrl(baseUrl, 'usage')
          : strategy === 'cline-pass-catalog'
            ? resolveClineCatalogUrl(baseUrl, 'pass')
            : appendPath(baseUrl, '/models');
    const parsed = manifestProjectedParser(await getJson(url, { method: 'GET', headers }), definition);
    return {
      models: requireModels(parsed.models),
      contributions: parsed.contributions,
      entitlementContributions: parsed.entitlementContributions,
    };
  }
  if (strategy === 'freemodel-catalog') {
    const [openAiPayload, claudePayload] = await Promise.all([
      getJson('https://api.freemodel.dev/v1/models', {
        method: 'GET',
        headers: createDiscoveryHeaders(provider, apiKey, connectionValues),
      }),
      getJson('https://cc.freemodel.dev/v1/models', {
        method: 'GET',
        headers: createDiscoveryHeaders(provider, apiKey, connectionValues),
      }),
    ]);
    const parsed = parseFreeModelCatalog(openAiPayload, claudePayload);
    return {
      models: requireModels(parsed.models),
      contributions: parsed.contributions,
    };
  }
  if (strategy === 'google-vertex-models') {
    if (provider.protocol === 'GoogleVertexAnthropic') {
      const payload = await getJson(resolveGoogleVertexPublisherModelsUrl(baseUrl, 'anthropic'), {
        method: 'GET',
        headers: createDiscoveryHeaders(provider, apiKey, connectionValues),
      });
      const admitted = requireModels(parseGoogleVertexPublisherModels(payload, 'anthropic'));
      return {
        models: admitted,
        contributions: projectGoogleVertexModelRoutes(admitted, baseUrl, '', 'GoogleVertexAnthropic'),
      };
    }
    const modelsBaseUrl = resolveGoogleVertexOpenAiBaseUrl(baseUrl);
    const payload = await getJson(appendPath(modelsBaseUrl, '/models'), {
      method: 'GET',
      headers: createDiscoveryHeaders(provider, apiKey, connectionValues),
    });
    const discovered = parseModelsPayload({ kind: 'custom-parser', parserId: 'openai-compatible' }, payload);
    const models =
      provider.protocol === 'GoogleVertexGemini'
        ? discovered.filter((model) => model.id.toLowerCase().includes('gemini'))
        : discovered;
    const admitted = requireModels(models);
    return {
      models: admitted,
      contributions: projectGoogleVertexModelRoutes(admitted, baseUrl, modelsBaseUrl, 'GoogleVertexGemini'),
    };
  }
  const surfaceDiscoveryStrategy = definition.discovery.strategy;
  const declarativeDiscovery = surfaceDiscoveryStrategy?.kind === 'json-catalog' ? surfaceDiscoveryStrategy : null;
  if (declarativeDiscovery) {
    const url = resolveDeclarativeDiscoveryUrl(declarativeDiscovery, baseUrl);
    const payload = await getJson(url, {
      method: declarativeDiscovery.method ?? 'GET',
      headers: {
        ...createDiscoveryHeaders(provider, apiKey, connectionValues),
        ...declarativeDiscovery.headers,
      },
    });
    const parsedModels = parseDeclarativeCatalog(declarativeDiscovery, payload);
    const discoveredModels = requireModels(
      parsedModels.map((model) => ({
        id: model.id,
        label: model.label,
        enabled: true,
        aliases: model.aliases,
      })),
    );
    const fallbackRoute = {
      protocol: provider.protocol,
      baseUrl,
    };
    const contributions = toDeclarativeCatalogContributions(parsedModels, fallbackRoute);
    const authoritative = definition.discovery.authority === 'authoritative-list';
    return {
      models:
        managedModels.length > 0 && !authoritative
          ? mergeManagedModelAvailability(managedModels, discoveredModels, {
              aliasesByModelId: buildManagedAliasIndex(provider.id),
            })
          : discoveredModels,
      contributions,
    };
  }
  if (strategy === 'volcengine-coding-plan-models') {
    // Both Anthropic and OpenAI Coding Plan protocols share the same /models surface.
    // Always resolve through the Coding Plan helper so OpenAI never hits a wrong
    // `baseUrl + /models` shape when the draft base is still the Anthropic `/api/coding`.
    return validateCodingPlanModels(provider.id, apiKey, baseUrl, candidateModelIds, managedModels);
  }
  if (strategy === 'anthropic-candidate-validation') {
    return {
      models: await validateAnthropicCandidateModels(
        provider,
        apiKey,
        baseUrl,
        candidateModelIds,
        managedModels,
        connectionValues,
      ),
    };
  }
  if (strategy === 'azure-deployment') {
    return { models: await validateAzureCandidateModels(apiKey, baseUrl, candidateModelIds, managedModels) };
  }
  if (strategy === 'google-ai-studio') {
    return {
      models: await discoverGoogleAiStudioModels(provider.id, apiKey, baseUrl, managedModels),
    };
  }
  const headers = createDiscoveryHeaders(provider, apiKey, connectionValues);
  if (strategy === 'ollama-tags') {
    return discoverOllamaInstalledModels(new URL(baseUrl).origin, headers, definition);
  }
  const url = appendPath(baseUrl, '/models');
  const payload = await getJson(url, {
    method: 'GET',
    headers,
  });
  const discoveredModels = requireModels(parseModelsPayload(strategy, payload));
  return {
    models:
      managedModels.length > 0
        ? mergeManagedModelAvailability(managedModels, discoveredModels, {
            aliasesByModelId: buildManagedAliasIndex(provider.id),
          })
        : discoveredModels,
  };
}

/**
 * Lists the models installed in a local Ollama runtime and reads each one's `/api/show` facts
 * (capabilities, trained context length). A model whose facts cannot be read stays listed with unknown
 * capabilities rather than failing discovery.
 */
async function discoverOllamaInstalledModels(
  origin: string,
  headers: HeadersInit,
  surface: ProviderSurfaceDefinition,
): Promise<ModelDiscoveryResult> {
  const tags = await getJson(appendPath(origin, '/api/tags'), { method: 'GET', headers });
  const names = parseModelsPayload('ollama-tags', tags).map((model) => model.id);
  const shows = await Promise.allSettled(
    names.map(
      async (name) =>
        [
          name,
          await getJson(appendPath(origin, '/api/show'), {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: name }),
          }),
        ] as const,
    ),
  );
  const parsed = parseOllamaInstalledModels(
    tags,
    new Map(shows.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))),
    surface,
  );
  return { models: requireModels(parsed.models), contributions: parsed.contributions };
}
