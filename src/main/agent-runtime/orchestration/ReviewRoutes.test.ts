import { describe, expect, it, vi } from 'vitest';

const release = vi.hoisted(() => vi.fn());
const planning = vi.hoisted(() => ({
  awaitFirstCatalogLoad: vi.fn(async () => undefined),
  resolveEffectiveCatalog: vi.fn(() => null as { lastRefreshError?: string } | null),
  resolveEffectiveModel: vi.fn((_providerId: string, modelId: string) => (modelId === 'gone' ? null : { modelId })),
  planEffectiveModelRequest: vi.fn((input: { providerId: string; modelId: string; controls?: object }) => ({
    ok: true,
    plan: { providerId: input.providerId, effectiveModelId: input.modelId, controls: input.controls },
  })),
}));
vi.mock('../../provider-catalog/ProviderCatalogRegistry', () => ({
  loadProviderSurface: vi.fn(async () => ({})),
}));
vi.mock('../../settings/provider-auth/ProviderConnectionService', () => ({
  providerConnectionService: { refreshProviderModels: vi.fn(async () => ({ success: true, models: [] })) },
}));
vi.mock('../../settings/provider-auth/ProviderRuntimeCredentialLease', () => ({
  freezeProviderRuntimeCredentials: vi.fn(),
  releaseProviderRuntimeCredentials: release,
}));
vi.mock('../../settings/provider-catalog/EffectiveModelResolver', () => planning);
vi.mock('../capabilities/RouteCapabilityResolver', () => ({
  resolveAgentRouteCapability: () => ({ reasoningContract: { kind: 'planned' } }),
}));
vi.mock('../../settings/settings-core/SettingsService', () => ({ settingsService: { providerConnections: {} } }));
vi.mock('../context/compactionPercent', () => ({ resolveCompactionPercentForProject: () => 80 }));

import { AppError } from '@shared/errors/appError';
import {
  freezeReviewRoutes,
  prepareReviewRoutes,
  withFrozenReviewRoute,
  type FrozenReviewRoute,
  type ReviewTurnRoute,
} from './ReviewRoutes';
import type { AgentModelSettings } from '@shared/types/settings';

const ready = (providerId: string): FrozenReviewRoute => ({
  status: 'ready',
  requestPlan: { providerId, effectiveModelId: 'review-model' } as never,
  reasoning: {} as never,
});
const turn = { providerId: 'turn-provider', credentialHandle: 'turn-lease' };
const unavailable = (reason: string) => new AppError('PERMISSION_REVIEW_ROUTE_UNAVAILABLE', reason);
const providers = { get: () => undefined } as never;
const turnRoute: ReviewTurnRoute = {
  providerId: 'turn-provider',
  selectedModelId: 'turn-model',
  requestPlan: { providerId: 'turn-provider', effectiveModelId: 'turn-model-fast' } as never,
  routeCapability: { reasoningContract: { kind: 'turn' } } as never,
  turnControls: { reasoningLevel: 'medium', maxContextMode: false, fastModel: true },
  projectRootPath: null,
};
const models = (closingReview?: AgentModelSettings['closingReview']): AgentModelSettings => ({
  default: { model: 'default-provider:default-model' },
  byAgent: {},
  ...(closingReview ? { closingReview } : {}),
});

describe('review routes', () => {
  it('refuses an unavailable review route with the caller error and never runs the review on the turn model', async () => {
    const review = vi.fn();
    const lease = vi.fn();
    await expect(
      withFrozenReviewRoute({ status: 'unavailable', reason: 'no model' }, turn, unavailable, review, lease),
    ).rejects.toMatchObject({ code: 'PERMISSION_REVIEW_ROUTE_UNAVAILABLE' });
    expect(review).not.toHaveBeenCalled();
    expect(lease).not.toHaveBeenCalled();
  });

  it("reuses the turn's lease for the same provider and leases another provider only for the request", async () => {
    const lease = vi.fn(async () => 'review-lease');
    const review = vi.fn(async (_route: unknown, handle: string) => handle);
    await expect(withFrozenReviewRoute(ready('turn-provider'), turn, unavailable, review, lease)).resolves.toBe(
      'turn-lease',
    );
    expect(lease).not.toHaveBeenCalled();
    await expect(withFrozenReviewRoute(ready('review-provider'), turn, unavailable, review, lease)).resolves.toBe(
      'review-lease',
    );
    expect(lease).toHaveBeenCalledWith('review-provider');
    expect(release).toHaveBeenCalledWith('review-lease');
  });

  it('refuses when the review provider cannot lease credentials', async () => {
    await expect(
      withFrozenReviewRoute(ready('review-provider'), turn, unavailable, vi.fn(), async () => {
        throw new Error('signed out');
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_REVIEW_ROUTE_UNAVAILABLE' });
  });

  it('freezes a closing review only for approved executions and follows the turn route when nothing is bound', () => {
    expect(freezeReviewRoutes(models(), turnRoute, false, providers).closingReview).toBeNull();
    expect(freezeReviewRoutes(models(), turnRoute, true, providers).closingReview).toEqual({
      status: 'ready',
      requestPlan: turnRoute.requestPlan,
      reasoning: { kind: 'turn' },
    });
  });

  it("re-plans the turn's selected model at a bound level and plans a bound model at its own level", () => {
    const levelOnly = freezeReviewRoutes(models({ reasoningLevel: 'high' }), turnRoute, true, providers).closingReview;
    expect(levelOnly?.requestPlan).toMatchObject({
      providerId: 'turn-provider',
      effectiveModelId: 'turn-model',
      controls: { reasoningLevel: 'high', fastModel: true },
    });
    const bound = freezeReviewRoutes(models({ model: 'top:best' }), turnRoute, true, providers).closingReview;
    expect(bound?.requestPlan).toMatchObject({ providerId: 'top', effectiveModelId: 'best', controls: {} });
  });

  it('fails an approved execution before any work when its bound closing-review model cannot be planned', () => {
    expect(() => freezeReviewRoutes(models({ model: 'top:gone' }), turnRoute, true, providers)).toThrow(
      expect.objectContaining({ code: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE' }),
    );
    expect(freezeReviewRoutes(models({ model: 'top:gone' }), turnRoute, false, providers).closingReview).toBeNull();
  });

  it('warms bound closing-review and permission-review catalogs before freezing cross-provider routes', async () => {
    let availability: 'unknown' | 'available' = 'unknown';
    planning.resolveEffectiveCatalog.mockReturnValue({ lastRefreshError: undefined });
    planning.resolveEffectiveModel.mockImplementation((providerId: string, modelId: string) =>
      providerId === 'google-ai-studio' && modelId === 'gemini-4-hydrogen'
        ? ({ modelId, availability } as never)
        : ({ modelId, availability: 'available' } as never),
    );
    const loadSurface = vi.fn(async () => ({}));
    const awaitFirstLoad = vi.fn(async () => {
      availability = 'available';
    });
    const refreshModels = vi.fn(async () => ({}));
    const lookup = { get: (id: string) => ({ id, status: 'verified' }) } as never;

    const prepared = await prepareReviewRoutes(
      {
        default: { model: 'chatgpt-account:gpt-6.1-terra' },
        byAgent: {},
        closingReview: { model: 'google-ai-studio:gemini-4-hydrogen' },
      },
      turnRoute,
      true,
      lookup,
      { loadSurface, awaitFirstLoad, refreshModels },
    );

    expect(loadSurface).toHaveBeenCalledWith('google-ai-studio');
    expect(loadSurface).toHaveBeenCalledWith('chatgpt-account');
    expect(awaitFirstLoad).toHaveBeenCalledWith('google-ai-studio', lookup, undefined);
    expect(refreshModels).not.toHaveBeenCalled();
    expect(prepared.closingReview).toMatchObject({
      status: 'ready',
      requestPlan: { providerId: 'google-ai-studio', effectiveModelId: 'gemini-4-hydrogen' },
    });
  });

  it('refreshes once when a verified bound review provider still has unknown model availability after first load', async () => {
    let availability: 'unknown' | 'available' = 'unknown';
    planning.resolveEffectiveCatalog.mockReturnValue({ lastRefreshError: undefined });
    planning.resolveEffectiveModel.mockImplementation(
      (_providerId: string, modelId: string) => ({ modelId, availability }) as never,
    );
    const refreshModels = vi.fn(async () => {
      availability = 'available';
    });
    const lookup = { get: (id: string) => ({ id, status: 'verified' }) } as never;

    const prepared = await prepareReviewRoutes(
      {
        default: { model: 'chatgpt-account:gpt-6.1-terra' },
        byAgent: {},
        closingReview: { model: 'google-ai-studio:gemini-4-hydrogen' },
      },
      turnRoute,
      true,
      lookup,
      { loadSurface: vi.fn(async () => ({})), awaitFirstLoad: vi.fn(async () => undefined), refreshModels },
    );

    expect(refreshModels).toHaveBeenCalledWith('google-ai-studio');
    expect(prepared.closingReview).toMatchObject({ status: 'ready' });
  });
});
