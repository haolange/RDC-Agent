import { addAbortListener } from 'node:events';
import { AppError } from '@shared/errors/appError';
import {
  resolveClosingReviewModel,
  resolvePermissionReviewModel,
  type CanonicalAgentModelId,
} from '@shared/utils/agentModelRoute';
import { loadProviderSurface } from '../../provider-catalog/ProviderCatalogRegistry';
import {
  awaitFirstCatalogLoad,
  planEffectiveModelRequest,
  resolveEffectiveCatalog,
  resolveEffectiveModel,
} from '../../settings/provider-catalog/EffectiveModelResolver';
import { providerConnectionService } from '../../settings/provider-auth/ProviderConnectionService';
import {
  freezeProviderRuntimeCredentials,
  releaseProviderRuntimeCredentials,
} from '../../settings/provider-auth/ProviderRuntimeCredentialLease';
import { settingsService } from '../../settings/settings-core/SettingsService';
import { resolveAgentRouteCapability } from '../capabilities/RouteCapabilityResolver';
import { resolveCompactionPercentForProject } from '../context/compactionPercent';
import type { AgentModelSettings } from '@shared/types/settings';
import type { AgentRouteCapability } from '@shared/types/agentRuntime';
import type { ConversationTurnControls, ReasoningSelection } from '@shared/types/modelCapability';
import type { RequestPlan } from '@shared/types/providerCapability';
import type { ProviderLookup } from '../../settings/settings-core/providerUserState';

/** A review's model route, frozen with the turn: ready to request, or unavailable with the reason it cannot be. */
export type FrozenReviewRoute =
  | {
      status: 'ready';
      requestPlan: RequestPlan;
      reasoning: AgentRouteCapability['reasoningContract'];
    }
  | { status: 'unavailable'; reason: string };

/** The turn's own route, which the closing review follows when Settings bind no model of its own. */
export interface ReviewTurnRoute {
  providerId: string;
  selectedModelId: string;
  requestPlan: RequestPlan;
  routeCapability: AgentRouteCapability;
  turnControls: ConversationTurnControls;
  projectRootPath: string | null;
}

function planRoute(
  route: CanonicalAgentModelId,
  controls: Partial<ConversationTurnControls> & { reasoningLevel?: ReasoningSelection },
  providers: ProviderLookup,
  projectRootPath: string | null,
): FrozenReviewRoute {
  const { providerId, modelId } = route;
  const effectiveModel = resolveEffectiveModel(providerId, modelId, providers);
  if (!effectiveModel) return { status: 'unavailable', reason: `${providerId}/${modelId} is not an available model.` };
  const planning = planEffectiveModelRequest({
    providerId,
    modelId,
    providers,
    controls,
    compactionThresholdPercent: resolveCompactionPercentForProject(projectRootPath),
  });
  if (!planning.ok) return { status: 'unavailable', reason: `${planning.code}: ${planning.message}` };
  const capability = resolveAgentRouteCapability(providers.get(providerId), modelId, effectiveModel, planning.plan);
  return { status: 'ready', requestPlan: planning.plan, reasoning: capability.reasoningContract };
}

/** The auto-review route: the review model from Settings, else the default. It never follows the turn's model. */
function freezePermissionReviewRoute(
  agentModels: AgentModelSettings,
  providers: ProviderLookup,
  projectRootPath: string | null,
): FrozenReviewRoute {
  const resolved = resolvePermissionReviewModel(agentModels);
  if (!resolved.route) return { status: 'unavailable', reason: 'no review or default model is set in Settings.' };
  return planRoute(
    resolved.route,
    resolved.reasoningLevel ? { reasoningLevel: resolved.reasoningLevel } : {},
    providers,
    projectRootPath,
  );
}

/**
 * The closing-review route of an approved execution: the turn's own route when Settings bind nothing, the turn's
 * model at the bound level when only a level is bound, and the bound model otherwise. A bound model that cannot be
 * planned is unavailable; it never falls back to the turn or the default.
 */
function freezeClosingReviewRoute(
  agentModels: AgentModelSettings,
  providers: ProviderLookup,
  turn: ReviewTurnRoute,
): FrozenReviewRoute {
  const choice = resolveClosingReviewModel(agentModels);
  if (choice.kind === 'follow-execution') {
    return { status: 'ready', requestPlan: turn.requestPlan, reasoning: turn.routeCapability.reasoningContract };
  }
  if (choice.kind === 'execution-model') {
    return planRoute(
      { providerId: turn.providerId, modelId: turn.selectedModelId },
      { ...turn.turnControls, reasoningLevel: choice.reasoningLevel },
      providers,
      turn.projectRootPath,
    );
  }
  if (!choice.route) return { status: 'unavailable', reason: 'the closing-review model in Settings is not valid.' };
  return planRoute(
    choice.route,
    choice.reasoningLevel ? { reasoningLevel: choice.reasoningLevel } : {},
    providers,
    turn.projectRootPath,
  );
}

export type ReadyReviewRoute = Extract<FrozenReviewRoute, { status: 'ready' }>;

export interface ReviewRouteWarmDeps {
  loadSurface?: (providerId: string) => Promise<unknown>;
  awaitFirstLoad?: (providerId: string, providers: ProviderLookup, signal?: AbortSignal) => Promise<void>;
  refreshModels?: (providerId: string) => Promise<unknown>;
  signal?: AbortSignal;
}

async function waitForSharedCatalogRefresh(refresh: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await refresh;
    return;
  }
  const abort = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => abort.reject(signal.reason));
  try {
    await Promise.race([refresh, abort.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

async function warmReviewModel(
  route: CanonicalAgentModelId | null,
  providers: ProviderLookup,
  deps: ReviewRouteWarmDeps,
) {
  deps.signal?.throwIfAborted();
  if (!route) return;
  const { providerId, modelId } = route;
  const loadSurface = deps.loadSurface ?? loadProviderSurface;
  const awaitFirstLoad = deps.awaitFirstLoad ?? awaitFirstCatalogLoad;
  const refreshModels = deps.refreshModels ?? ((id: string) => providerConnectionService.refreshProviderModels(id));
  await loadSurface(providerId);
  deps.signal?.throwIfAborted();
  await awaitFirstLoad(providerId, providers, deps.signal);
  deps.signal?.throwIfAborted();
  if (providers.get(providerId)?.status !== 'verified') return;
  const catalog = resolveEffectiveCatalog(providerId, providers);
  const model = resolveEffectiveModel(providerId, modelId, providers);
  const unproven = !model ? Boolean(catalog) : model.availability === 'unknown' || Boolean(catalog?.lastRefreshError);
  if (unproven) await waitForSharedCatalogRefresh(refreshModels(providerId), deps.signal);
  deps.signal?.throwIfAborted();
}

export type ReviewRouteLoader = (signal?: AbortSignal) => Promise<FrozenReviewRoute>;

function loadReviewRoute(
  model: CanonicalAgentModelId | null,
  providers: ProviderLookup,
  deps: ReviewRouteWarmDeps,
  resolve: () => FrozenReviewRoute,
): ReviewRouteLoader {
  let ready: ReadyReviewRoute | undefined;
  return async (signal) => {
    const activeSignal = signal ?? deps.signal;
    activeSignal?.throwIfAborted();
    if (ready) return ready;
    await warmReviewModel(model, providers, { ...deps, signal: activeSignal });
    const route = resolve();
    if (route.status === 'ready') ready = route;
    return route;
  };
}

/** The closing review of an approved execution on this turn route; its provider catalog loads when it is needed. */
export function createClosingReviewRoute(
  agentModels: AgentModelSettings,
  turn: ReviewTurnRoute,
  providers: ProviderLookup = settingsService.providerConnections,
  deps: ReviewRouteWarmDeps = {},
): ReviewRouteLoader {
  const settings = structuredClone(agentModels);
  const closing = resolveClosingReviewModel(settings);
  return loadReviewRoute(closing.kind === 'model' ? closing.route : null, providers, deps, () =>
    freezeClosingReviewRoute(settings, providers, turn),
  );
}

/** The configured choices belong to the turn. A provider catalog loads when its review is needed. */
export function createReviewRoutes(
  agentModels: AgentModelSettings,
  turn: ReviewTurnRoute,
  approved: boolean,
  providers: ProviderLookup = settingsService.providerConnections,
  deps: ReviewRouteWarmDeps = {},
): { permissionReview: ReviewRouteLoader; closingReview: ReviewRouteLoader | null } {
  const settings = structuredClone(agentModels);
  const permission = resolvePermissionReviewModel(settings);
  return {
    closingReview: approved ? createClosingReviewRoute(settings, turn, providers, deps) : null,
    permissionReview: loadReviewRoute(permission.route, providers, deps, () =>
      freezePermissionReviewRoute(settings, providers, turn.projectRootPath),
    ),
  };
}

/**
 * Runs one review on a frozen route with a credential leased for this request alone; the turn's own lease is reused
 * when the review uses the same provider. An unavailable route, or a provider whose credentials cannot be leased,
 * refuses with the caller's error; it never borrows another model.
 */
export async function withFrozenReviewRoute<T>(
  route: FrozenReviewRoute,
  turn: { providerId: string; credentialHandle: string },
  unavailable: (reason: string) => Error,
  review: (ready: ReadyReviewRoute, credentialHandle: string) => Promise<T>,
  lease: (providerId: string) => Promise<string> = async (providerId) =>
    (await freezeProviderRuntimeCredentials(providerId)).handle,
): Promise<T> {
  if (route.status === 'unavailable') throw unavailable(route.reason);
  if (route.requestPlan.providerId === turn.providerId) return review(route, turn.credentialHandle);
  let handle: string;
  try {
    handle = await lease(route.requestPlan.providerId);
  } catch (error) {
    throw unavailable(`review credentials are unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return await review(route, handle);
  } finally {
    releaseProviderRuntimeCredentials(handle);
  }
}

/**
 * Before an approved execution does any work (plan approval, preparation of the approved turn): its closing review
 * can be planned and, on a provider other than the execution's, a credential can be leased now. Each review still
 * leases its own credential, so a sign-in that lapses mid-run fails at that review.
 */
export async function assertClosingReviewRouteReady(
  loadRoute: ReviewRouteLoader,
  executionProviderId: string,
  signal?: AbortSignal,
  lease?: (providerId: string) => Promise<string>,
): Promise<void> {
  const route = await loadRoute(signal);
  const model =
    route.status === 'ready' ? `${route.requestPlan.providerId}/${route.requestPlan.effectiveModelId}` : null;
  await withFrozenReviewRoute(
    route,
    { providerId: executionProviderId, credentialHandle: '' },
    (reason) =>
      new AppError('CLOSING_REVIEW_ROUTE_UNAVAILABLE', model ? `closing-review model ${model}: ${reason}` : reason),
    async () => undefined,
    lease,
  );
}
