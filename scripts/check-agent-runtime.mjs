import { createRequire } from 'module';
import { assertBuiltinProfileContracts } from './builtin-profile-contracts.mjs';

const require = createRequire(import.meta.url);
require('./register-ts-source.cjs');

const repoRoot = process.cwd();

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function configuredProvider(id, modelIds) {
  const { createProviderEntryFromCatalog } = require('../src/main/provider-catalog/ProviderCatalogRegistry.ts');
  const provider = createProviderEntryFromCatalog(id);
  return {
    ...provider,
    enabled: true,
    hasStoredSecret: true,
    isConfigured: true,
    status: 'verified',
    models: modelIds.map((modelId) => ({
      id: modelId,
      label: modelId,
      enabled: true,
      contextWindowTokens: null,
    })),
  };
}

function effectiveModel(provider, modelId, overrides = {}) {
  return {
    providerId: provider.id,
    modelId,
    label: modelId,
    aliases: [],
    enabled: true,
    route: {
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      source: 'catalog',
      contracts: require('../src/main/provider-catalog/ProviderCatalogRegistry.ts')
        .getLoadedProviderSurface(provider.id)
        ?.routes.find((route) => route.protocol === provider.protocol)?.contracts,
    },
    availability: 'available',
    contextTiers: [{ id: 'default', label: 'Default', activation: { kind: 'implicit' }, entitlement: 'granted' }],
    defaultBudgetTokens: 128000,
    controls: {
      fast: { state: 'unsupported', fixedValue: false },
      maxContext: { state: 'unsupported', fixedValue: false },
      reasoning: {
        kind: 'none',
        supportsOff: true,
        levels: [],
        defaultSelection: 'off',
        wireProfile: { kind: 'none' },
      },
    },
    toolCalling: { state: 'supported' },
    visionInput: { state: 'unknown' },
    structuredOutput: { state: 'unknown' },
    provenance: [],
    ...overrides,
  };
}

async function main() {
  const { loadProviderSurface } = require('../src/main/provider-catalog/ProviderCatalogRegistry.ts');
  await Promise.all(['kimi-coding-plan', 'grok-account', 'openrouter'].map((id) => loadProviderSurface(id)));

  const {
    resolveAgentRouteCapability,
    describeRouteCapabilityDiagnostic,
  } = require('../src/main/agent-runtime/capabilities/RouteCapabilityResolver.ts');

  const kimi = configuredProvider('kimi-coding-plan', ['kimi-for-coding']);
  const kimiCapability = resolveAgentRouteCapability(kimi, 'kimi-for-coding', effectiveModel(kimi, 'kimi-for-coding'));
  assert(
    kimiCapability.toolCallingMode === 'native-structured',
    'kimi-coding-plan must resolve to native structured tool calling.',
  );
  assert(kimiCapability.supportsToolResults === true, 'native structured routes must support tool results.');

  const grok = configuredProvider('grok-account', ['grok-4.5']);
  const grokCapability = resolveAgentRouteCapability(
    grok,
    'grok-4.5',
    effectiveModel(grok, 'grok-4.5', {
      toolCalling: { state: 'unknown' },
    }),
  );
  assert(
    grokCapability.toolCallingMode === 'text-only',
    'grok-account must fail closed while structured tool calling remains unverified.',
  );
  assert(
    grokCapability.supportsToolResults === false,
    'Unverified grok-account routes must not receive synthetic tool-result support.',
  );
  assert(
    describeRouteCapabilityDiagnostic(grokCapability, 2)?.code === 'route_tool_calling_unknown',
    'unknown tool calling must use the unknown diagnostic, not unsupported.',
  );

  const openRouter = configuredProvider('openrouter', ['anthropic/claude-haiku-latest']);
  const openRouterCapability = resolveAgentRouteCapability(
    openRouter,
    'anthropic/claude-haiku-latest',
    effectiveModel(openRouter, 'anthropic/claude-haiku-latest', {
      toolCalling: { state: 'unsupported' },
    }),
  );
  assert(
    openRouterCapability.toolCallingMode === 'text-only',
    'an explicitly unsupported EffectiveModel must stay text-only.',
  );
  assert(
    describeRouteCapabilityDiagnostic(openRouterCapability, 2)?.code === 'route_tool_calling_unsupported',
    'text-only routes with tools should emit a capability diagnostic.',
  );

  const disabledCapability = resolveAgentRouteCapability(undefined, 'missing-model');
  assert(disabledCapability.toolCallingMode === 'disabled', 'missing providers must fail closed.');

  assertBuiltinProfileContracts(repoRoot);

  console.log('[agent-runtime] OK');
}

try {
  await main();
} catch (error) {
  console.error('[agent-runtime] FAILED');
  console.error(error);
  process.exitCode = 1;
}
