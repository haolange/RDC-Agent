import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  agentModels: { default: { model: 'turn-provider:turn-model' }, byAgent: {} } as Record<string, unknown>,
  lease: vi.fn(async (): Promise<{ handle: string }> => ({ handle: 'review-lease' })),
}));

vi.mock('../../settings/agent-manifests/effectiveAgentSnapshot', () => ({
  resolveEnabledAgentDefinition: () => ({ reasoningLevel: 'medium' }),
}));
vi.mock('../../settings/provider-catalog/EffectiveModelResolver', () => ({
  awaitFirstCatalogLoad: vi.fn(async () => undefined),
  resolveEffectiveCatalog: vi.fn(() => null),
  resolveEffectiveModel: vi.fn((_providerId: string, modelId: string) => ({ modelId })),
  planEffectiveModelRequest: vi.fn((input: { providerId: string; modelId: string; controls?: object }) => ({
    ok: true,
    plan: { providerId: input.providerId, effectiveModelId: input.modelId },
    controls: { reasoningLevel: 'medium', maxContextMode: false, fastModel: false },
    warnings: [],
  })),
}));
vi.mock('../capabilities/RouteCapabilityResolver', () => ({
  resolveAgentRouteCapability: () => ({ reasoningContract: { kind: 'planned' } }),
}));
vi.mock('../context/compactionPercent', () => ({ resolveCompactionPercentForProject: () => 80 }));
vi.mock('../../settings/settings-core/SettingsService', () => ({
  settingsService: {
    providerConnections: { get: () => undefined },
    snapshot: () => ({ user: { agentModels: state.agentModels } }),
  },
}));
vi.mock('../../provider-catalog/ProviderCatalogRegistry', () => ({ loadProviderSurface: vi.fn(async () => ({})) }));
vi.mock('../../settings/provider-auth/ProviderConnectionService', () => ({
  providerConnectionService: { refreshProviderModels: vi.fn(async () => ({ success: true, models: [] })) },
}));
vi.mock('../../settings/provider-auth/ProviderRuntimeCredentialLease', () => ({
  freezeProviderRuntimeCredentials: state.lease,
  releaseProviderRuntimeCredentials: vi.fn(),
}));

import { assertSessionModelAndControls, bindExecutableRouteCheck } from './sessionModelGate';

const controls = { reasoningLevel: 'medium', maxContextMode: false, fastModel: false } as const;

describe('session model gate', () => {
  beforeEach(() => {
    bindExecutableRouteCheck(async () => ({ providerId: 'turn-provider', modelId: 'turn-model' }));
    state.lease.mockReset();
    state.lease.mockResolvedValue({ handle: 'review-lease' });
  });

  it('refuses approval when the bound closing-review model cannot lease credentials, before anything starts', async () => {
    state.agentModels = {
      default: { model: 'turn-provider:turn-model' },
      byAgent: {},
      closingReview: { model: 'grok:review' },
    };
    state.lease.mockRejectedValue(new Error('PROVIDER_AUTH_EXPIRED: sign in again'));
    await expect(assertSessionModelAndControls('general', null, controls, null)).rejects.toMatchObject({
      code: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE',
      message: expect.stringContaining('grok/review'),
    });
  });

  it('approves when the closing review follows the execution route', async () => {
    state.agentModels = { default: { model: 'turn-provider:turn-model' }, byAgent: {} };
    await expect(assertSessionModelAndControls('general', null, controls, null)).resolves.toBeUndefined();
    expect(state.lease).not.toHaveBeenCalled();
  });
});
