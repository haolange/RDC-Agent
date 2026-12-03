import { describe, expect, it } from 'vitest';
import { resolvedCapability, resolveCatalogCapability } from './capabilityResolution';
import type { EffectiveCatalogSnapshot, EffectiveModel } from '@shared/types/providerCapability';

const effectiveModel = (overrides: Partial<EffectiveModel> = {}): EffectiveModel => ({
  providerId: 'provider-b',
  modelId: 'model-b',
  label: 'Model B',
  aliases: [],
  enabled: true,
  route: { protocol: 'OpenAICompatibleChatCompletions', baseUrl: 'https://example.test', source: 'catalog' },
  availability: 'available',
  presencePolicy: 'maintained',
  contextTiers: [],
  defaultBudgetTokens: 128_000,
  controls: {
    reasoning: {
      kind: 'none',
      supportsOff: true,
      levels: [],
      defaultSelection: 'off',
      wireProfile: { kind: 'none' },
    },
    fast: { state: 'unsupported', fixedValue: false },
    maxContext: { state: 'unsupported', fixedValue: false },
  },
  toolCalling: { state: 'supported' },
  visionInput: { state: 'unsupported' },
  structuredOutput: { state: 'supported' },
  provenance: [],
  catalogRevision: 'catalog-b',
  routeRevision: 'route-b',
  ...overrides,
});

describe('capability resolution state', () => {
  const route = { providerId: 'provider-b', modelId: 'model-b' };
  const projection = (models: EffectiveModel[], extra: Partial<EffectiveCatalogSnapshot> = {}) => ({
    snapshot: { models, refreshing: false, ...extra } as EffectiveCatalogSnapshot,
    loading: false,
  });

  it('reads an unproven model as unconfirmed, loading while a read is in flight', () => {
    expect(resolveCatalogCapability(route, undefined).status).toBe('loading');
    expect(resolveCatalogCapability(route, projection([])).status).toBe('unconfirmed');
    for (const model of [
      effectiveModel({ availability: 'unknown' }),
      effectiveModel({ toolCalling: { state: 'unknown' } }),
      effectiveModel({ defaultBudgetTokens: undefined }),
    ]) {
      expect(resolveCatalogCapability(route, projection([model])).status).toBe('unconfirmed');
      expect(resolveCatalogCapability(route, projection([model], { refreshing: true })).status).toBe('loading');
    }
    expect(resolveCatalogCapability(route, { ...projection([]), error: 'offline' })).toEqual({
      status: 'error',
      message: 'offline',
    });
  });

  it('does not take a failed discovery for a verdict on the model', () => {
    const rejected = effectiveModel({ availability: 'unavailable', unavailableReason: 'HTTP 401' });
    expect(resolveCatalogCapability(route, projection([rejected], { lastRefreshError: 'HTTP 401' })).status).toBe(
      'unconfirmed',
    );
    expect(resolveCatalogCapability(route, projection([rejected]))).toMatchObject({
      status: 'unavailable',
      reason: 'model-unavailable',
    });
  });

  it.each([
    [effectiveModel({ enabled: false }), 'model-disabled'],
    [effectiveModel({ toolCalling: { state: 'unsupported' } }), 'tools-unsupported'],
  ] as const)('names why the catalog rules the model out', (model, reason) => {
    expect(resolveCatalogCapability(route, projection([model]))).toMatchObject({ status: 'unavailable', reason });
  });

  it('is ready on an executable model and refreshing while a newer read runs', () => {
    const ready = resolveCatalogCapability(route, projection([effectiveModel()]));
    expect(ready.status).toBe('ready');
    expect(resolvedCapability(ready)?.routeRevision).toBe('route-b');
    expect(resolveCatalogCapability(route, projection([effectiveModel()], { refreshing: true })).status).toBe(
      'refreshing',
    );
  });
});
