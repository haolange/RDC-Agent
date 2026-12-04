import { beforeEach, expect, it, vi } from 'vitest';
import { requireExecutableRoute, resolveExecutableRoute } from './ExecutableRoute';
import type { EffectiveModel } from '@shared/types/providerCapability';

type CatalogModel = Pick<
  EffectiveModel,
  'modelId' | 'enabled' | 'availability' | 'route' | 'toolCalling' | 'defaultBudgetTokens' | 'routeRevision'
>;

const fixture = vi.hoisted(() => ({
  providerStatus: 'verified' as string,
  catalog: { catalogRevision: 'catalog-1', lastRefreshError: undefined as string | undefined, models: [] as unknown[] },
  /** What a forced discovery leaves in the catalog. */
  afterRefresh: null as null | { catalogRevision: string; lastRefreshError?: string; models: unknown[] },
  refreshes: 0,
}));

vi.mock('../settings/settings-core/SettingsService', () => ({
  settingsService: { providerConnections: { get: () => ({ id: 'provider', status: fixture.providerStatus }) } },
}));
vi.mock('../provider-catalog/ProviderCatalogRegistry', () => ({ loadProviderSurface: async () => ({}) }));
vi.mock('../settings/agent-manifests/effectiveAgentSnapshot', () => ({
  resolveEffectiveAgentSnapshot: () => ({ profile: { compiledRoute: { providerId: 'provider', modelId: 'model' } } }),
}));
vi.mock('../settings/provider-catalog/EffectiveModelResolver', () => ({
  awaitFirstCatalogLoad: async () => undefined,
  resolveEffectiveCatalog: () => fixture.catalog,
  resolveEffectiveModel: (_providerId: string, modelId: string) =>
    (fixture.catalog.models as CatalogModel[]).find((model) => model.modelId === modelId) ?? null,
}));
vi.mock('../settings/provider-auth/ProviderConnectionService', () => ({
  providerConnectionService: {
    refreshProviderModels: async () => {
      fixture.refreshes += 1;
      if (fixture.afterRefresh) fixture.catalog = { lastRefreshError: undefined, ...fixture.afterRefresh };
      return { success: !fixture.afterRefresh?.lastRefreshError, models: [] };
    },
  },
}));
// The preflight answers from the catalog as it stands, which is what the authority revalidates.
vi.mock('./ConversationRoutePreflight', () => ({
  resolveAgentRoutePreflight: () => {
    if (fixture.providerStatus !== 'verified') {
      return {
        ok: false,
        diagnostic: { code: 'CONVERSATION_LLM_PROVIDER_UNAVAILABLE', providerId: 'provider', modelId: 'model' },
      };
    }
    const model = (fixture.catalog.models as CatalogModel[]).find((entry) => entry.modelId === 'model');
    const executable = model?.availability === 'available' && model.toolCalling?.state === 'supported';
    return executable
      ? { ok: true, providerId: 'provider', modelId: 'model' }
      : {
          ok: false,
          diagnostic: {
            code: 'CONVERSATION_LLM_TOOLS_UNAVAILABLE',
            providerId: 'provider',
            modelId: 'model',
            userMessage: 'not executable',
            technicalMessage: 'MODEL_UNAVAILABLE: provider/model is not Agent-executable.',
          },
        };
  },
}));

const model = (patch: Partial<CatalogModel> = {}): CatalogModel => ({
  modelId: 'model',
  enabled: true,
  availability: 'available',
  route: { protocol: 'OpenAIResponses', baseUrl: 'https://example.test/v1', source: 'catalog' },
  toolCalling: { state: 'supported' },
  defaultBudgetTokens: 100_000,
  routeRevision: 'route-1',
  ...patch,
});

const request = { agentId: 'general', modelOverride: null, projectRootPath: null };

beforeEach(() => {
  fixture.providerStatus = 'verified';
  fixture.catalog = { catalogRevision: 'catalog-1', lastRefreshError: undefined, models: [model()] };
  fixture.afterRefresh = null;
  fixture.refreshes = 0;
});

it('runs a model the cached catalog has not proven after one silent discovery, keeping the arrival revisions', async () => {
  fixture.catalog.models = [model({ toolCalling: { state: 'unknown' } })];
  fixture.afterRefresh = { catalogRevision: 'catalog-2', models: [model({ routeRevision: 'route-2' })] };
  const { preflight, arrival } = await resolveExecutableRoute(request);
  expect(preflight.ok).toBe(true);
  expect(fixture.refreshes).toBe(1);
  expect(arrival).toEqual({ catalogRevision: 'catalog-1', routeRevision: 'route-1' });
});

it('revalidates once when a rejected discovery is all that marks the model unavailable', async () => {
  fixture.catalog = {
    catalogRevision: 'catalog-1',
    lastRefreshError: 'HTTP 401',
    models: [model({ availability: 'unavailable' })],
  };
  fixture.afterRefresh = { catalogRevision: 'catalog-1', lastRefreshError: 'HTTP 401', models: fixture.catalog.models };
  await expect(requireExecutableRoute(request)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(fixture.refreshes).toBe(1);
});

it.each([
  [
    'a model without tool calls',
    () => (fixture.catalog.models = [model({ toolCalling: { state: 'unsupported' } })]),
    'MODEL_TOOLS_UNSUPPORTED',
  ],
  [
    'a disabled model',
    () => (fixture.catalog.models = [model({ enabled: false, availability: 'unknown' })]),
    'MODEL_DISABLED',
  ],
  ['a revoked sign-in', () => (fixture.providerStatus = 'failed'), 'PROVIDER_AUTH_EXPIRED'],
])('fails %s at once with its own reason, without a discovery', async (_name, arrange, code) => {
  arrange();
  await expect(requireExecutableRoute(request)).rejects.toMatchObject({ code });
  expect(fixture.refreshes).toBe(0);
});
