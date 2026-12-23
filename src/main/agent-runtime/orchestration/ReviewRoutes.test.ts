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
  assertClosingReviewRouteReady,
  createClosingReviewRoute,
  createReviewRoutes,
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

  it('provides a closing review only for approved executions and follows the turn route when nothing is bound', async () => {
    expect(createReviewRoutes(models(), turnRoute, false, providers).closingReview).toBeNull();
    expect(await createReviewRoutes(models(), turnRoute, true, providers).closingReview!()).toEqual({
      status: 'ready',
      requestPlan: turnRoute.requestPlan,
      reasoning: { kind: 'turn' },
    });
  });

  it("re-plans the turn's selected model at a bound level and plans a bound model at its own level", async () => {
    const levelOnly = await createReviewRoutes(models({ reasoningLevel: 'high' }), turnRoute, true, providers)
      .closingReview!();
    expect(levelOnly).toMatchObject({
      requestPlan: {
        providerId: 'turn-provider',
        effectiveModelId: 'turn-model',
        controls: { reasoningLevel: 'high', fastModel: true },
      },
    });
    const bound = await createReviewRoutes(models({ model: 'top:best' }), turnRoute, true, providers).closingReview!();
    expect(bound).toMatchObject({ requestPlan: { providerId: 'top', effectiveModelId: 'best', controls: {} } });
  });

  it('reports an unavailable bound closing model when an approved execution requests review', async () => {
    const routes = createReviewRoutes(models({ model: 'top:gone' }), turnRoute, true, providers);
    await expect(routes.closingReview!()).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('top/gone'),
    });
    expect(createReviewRoutes(models({ model: 'top:gone' }), turnRoute, false, providers).closingReview).toBeNull();
  });

  it('checks before work starts that the closing review can plan and lease, naming the model when it cannot', async () => {
    await expect(
      assertClosingReviewRouteReady(
        createClosingReviewRoute(models({ model: 'top:gone' }), turnRoute, providers),
        'turn-provider',
      ),
    ).rejects.toMatchObject({ code: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE', message: expect.stringContaining('top/gone') });

    const signedOut = vi.fn(async () => {
      throw new Error('account sign-in expired');
    });
    await expect(
      assertClosingReviewRouteReady(
        createClosingReviewRoute(models({ model: 'top:best' }), turnRoute, providers),
        'turn-provider',
        undefined,
        signedOut,
      ),
    ).rejects.toMatchObject({
      code: 'CLOSING_REVIEW_ROUTE_UNAVAILABLE',
      message: expect.stringMatching(/closing-review model top\/best: .*account sign-in expired/u),
    });

    release.mockClear();
    const leased = vi.fn(async () => 'review-lease');
    await assertClosingReviewRouteReady(
      createClosingReviewRoute(models({ model: 'top:best' }), turnRoute, providers),
      'turn-provider',
      undefined,
      leased,
    );
    expect(leased).toHaveBeenCalledWith('top');
    expect(release).toHaveBeenCalledWith('review-lease');

    const sameProvider = vi.fn(async () => 'unused');
    await assertClosingReviewRouteReady(
      createClosingReviewRoute(models(), turnRoute, providers),
      'turn-provider',
      undefined,
      sameProvider,
    );
    expect(sameProvider).not.toHaveBeenCalled();
  });

  it('warms a bound closing route and loads a permission model only when review requires one', async () => {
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

    const prepared = createReviewRoutes(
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

    expect(loadSurface).not.toHaveBeenCalled();
    const closing = await prepared.closingReview!();
    expect(loadSurface).toHaveBeenCalledWith('google-ai-studio');
    expect(loadSurface).not.toHaveBeenCalledWith('chatgpt-account');
    await prepared.permissionReview();
    expect(loadSurface).toHaveBeenCalledWith('chatgpt-account');
    expect(awaitFirstLoad).toHaveBeenCalledWith('google-ai-studio', lookup, undefined);
    expect(refreshModels).not.toHaveBeenCalled();
    expect(closing).toMatchObject({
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

    const prepared = createReviewRoutes(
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

    await expect(prepared.closingReview!()).resolves.toMatchObject({ status: 'ready' });
    expect(refreshModels).toHaveBeenCalledWith('google-ai-studio');
  });

  it('ends a closing request on Stop while the shared provider refresh is still pending', async () => {
    planning.resolveEffectiveCatalog.mockReturnValue({ lastRefreshError: undefined });
    planning.resolveEffectiveModel.mockReturnValue({ modelId: 'bound', availability: 'unknown' } as never);
    const controller = new AbortController();
    const refresh = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    const routes = createReviewRoutes(
      models({ model: 'top:bound' }),
      turnRoute,
      true,
      {
        get: () => ({ status: 'verified' }),
      } as never,
      {
        refreshModels: () => {
          started.resolve();
          return refresh.promise;
        },
      },
    );
    const review = routes.closingReview!(controller.signal);
    await started.promise;
    controller.abort();
    await expect(review).rejects.toBe(controller.signal.reason);
    refresh.resolve(undefined);
  });
});
