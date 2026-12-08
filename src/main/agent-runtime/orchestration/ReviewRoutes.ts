import {
  resolveClosingReviewModel,
  resolvePermissionReviewModel,
  type CanonicalAgentModelId,
} from '@shared/utils/agentModelRoute';
import { AppError } from '@shared/errors/appError';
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

/**
 * Ensures any Settings-bound review provider has loaded its manifest surface and initial catalog before
 * `freezeReviewRoutes` resolves its model, mirroring `resolveExecutableRoute` for cross-provider reviews.
 */
export async function prepareReviewRoutes(
  agentModels: AgentModelSettings,
  turn: ReviewTurnRoute,
  approved: boolean,
  providers: ProviderLookup = settingsService.providerConnections,
  deps: ReviewRouteWarmDeps = {},
): Promise<{ permissionReview: FrozenReviewRoute; closingReview: ReadyReviewRoute | null }> {
  const routes: CanonicalAgentModelId[] = [];
  const closing = approved ? resolveClosingReviewModel(agentModels) : null;
  if (closing?.kind === 'model' && closing.route) routes.push(closing.route);
  const permission = resolvePermissionReviewModel(agentModels);
  if (permission.route) routes.push(permission.route);

  const loadSurface = deps.loadSurface ?? loadProviderSurface;
  const awaitFirstLoad = deps.awaitFirstLoad ?? awaitFirstCatalogLoad;
  const refreshModels =
    deps.refreshModels ?? ((providerId: string) => providerConnectionService.refreshProviderModels(providerId));
  const seen = new Set<string>();
  for (const route of routes) {
    const key = `${route.providerId}\0${route.modelId}`;
    if (seen.has(key) || deps.signal?.aborted) continue;
    seen.add(key);
    await loadSurface(route.providerId);
    await awaitFirstLoad(route.providerId, providers, deps.signal);
    if (deps.signal?.aborted || providers.get(route.providerId)?.status !== 'verified') continue;
    const catalog = resolveEffectiveCatalog(route.providerId, providers);
    const model = resolveEffectiveModel(route.providerId, route.modelId, providers);
    const unproven = !model ? Boolean(catalog) : model.availability === 'unknown' || Boolean(catalog?.lastRefreshError);
    if (unproven) {
      await refreshModels(route.providerId).catch(() => undefined);
    }
  }
  return freezeReviewRoutes(agentModels, turn, approved, providers);
}

/**
 * Both review routes of one turn; only an approved execution has a closing review. An approved execution whose
 * closing-review route cannot be planned fails here, before any work, rather than at its first declaration.
 */
export function freezeReviewRoutes(
  agentModels: AgentModelSettings,
  turn: ReviewTurnRoute,
  approved: boolean,
  providers: ProviderLookup = settingsService.providerConnections,
): { permissionReview: FrozenReviewRoute; closingReview: ReadyReviewRoute | null } {
  const closingReview = approved ? freezeClosingReviewRoute(agentModels, providers, turn) : null;
  if (closingReview?.status === 'unavailable')
    throw new AppError('CLOSING_REVIEW_ROUTE_UNAVAILABLE', closingReview.reason);
  return {
    permissionReview: freezePermissionReviewRoute(agentModels, providers, turn.projectRootPath),
    closingReview,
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
