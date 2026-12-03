import { AppError } from '@shared/errors/appError';
import { formatAgentManifestDiagnostic } from '@shared/utils/agentManifestDiagnostic';
import { classifyAgentToolEligibility } from '@shared/utils/agentToolCapability';
import { loadProviderSurface } from '../provider-catalog/ProviderCatalogRegistry';
import { providerConnectionService } from '../settings/provider-auth/ProviderConnectionService';
import { resolveEffectiveAgentSnapshot } from '../settings/agent-manifests/effectiveAgentSnapshot';
import {
  awaitFirstCatalogLoad,
  resolveEffectiveCatalog,
  resolveEffectiveModel,
} from '../settings/provider-catalog/EffectiveModelResolver';
import { settingsService } from '../settings/settings-core/SettingsService';
import { resolveAgentRoutePreflight } from './ConversationRoutePreflight';
import type { AgentRole } from '@shared/types/agent';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type {
  AgentRoutePreflight,
  AgentRoutePreflightBlocked,
  AgentRoutePreflightOk,
} from './ConversationRoutePreflight';

export interface ExecutableRouteRequest {
  agentId: AgentRole;
  /** The session's model choice; without one the Agent's compiled route runs. */
  modelOverride: { providerId: string; modelId: string } | null;
  projectRootPath: string | null;
  signal?: AbortSignal;
}

/** The catalog as main held it when the request arrived, before main loaded or revalidated anything for it. */
export interface CatalogArrival {
  catalogRevision?: string;
  routeRevision?: string;
}

export interface ExecutableRoute {
  preflight: AgentRoutePreflight;
  arrival: CatalogArrival;
}

function requestedRoute(request: ExecutableRouteRequest): { providerId: string; modelId: string } | null {
  if (request.modelOverride) return request.modelOverride;
  const compiled = resolveEffectiveAgentSnapshot(request.agentId, request.projectRootPath).profile?.compiledRoute;
  return compiled?.providerId && compiled.modelId
    ? { providerId: compiled.providerId, modelId: compiled.modelId }
    : null;
}

function catalogArrival(route: { providerId: string; modelId: string } | null): CatalogArrival {
  if (!route) return {};
  const providers = settingsService.providerConnections;
  return {
    catalogRevision: resolveEffectiveCatalog(route.providerId, providers)?.catalogRevision,
    routeRevision: resolveEffectiveModel(route.providerId, route.modelId, providers)?.routeRevision,
  };
}

/** The model as the catalog lists it, disabled or internal entries included, for naming why it cannot run. */
function listedModel(providerId: string, modelId: string) {
  return resolveEffectiveCatalog(providerId, settingsService.providerConnections)?.models.find(
    (model) => model.modelId === modelId,
  );
}

/**
 * Whether the catalog has simply not proven the model yet on a signed-in provider: the model is absent, its
 * availability, tools or budget are still unknown, or it reads unavailable only because the last discovery failed
 * (a rejected discovery marks every model unavailable until one succeeds). One forced discovery can settle each of
 * these; an unconfigured provider, a revoked sign-in or a model the catalog itself rules out cannot.
 */
function unproven(route: { providerId: string; modelId: string }): boolean {
  if (settingsService.providerConnections.get(route.providerId)?.status !== 'verified') return false;
  const catalog = resolveEffectiveCatalog(route.providerId, settingsService.providerConnections);
  const model = catalog?.models.find((entry) => entry.modelId === route.modelId);
  if (!model) return true;
  const eligibility = classifyAgentToolEligibility(model);
  if (eligibility === 'unavailable') return Boolean(catalog?.lastRefreshError);
  return eligibility === 'availability-unknown' || eligibility === 'tools-unknown' || eligibility === 'budget-unknown';
}

/**
 * The one authority on whether an Agent can run on a model now, shared by turn start, plan approval and the session
 * model choice. It waits for the provider's first catalog load, and when the answer is only "not proven yet" it forces
 * one discovery and answers again, so a stale or still-loading catalog never fails an action the person took.
 */
export async function resolveExecutableRoute(request: ExecutableRouteRequest): Promise<ExecutableRoute> {
  const route = requestedRoute(request);
  const arrival = catalogArrival(route);
  if (route) {
    if (!(await loadProviderSurface(route.providerId))) {
      throw new AppError('PROVIDER_UNAVAILABLE', `${route.providerId} is not in the compiled Catalog.`);
    }
    await awaitFirstCatalogLoad(route.providerId, settingsService.providerConnections, request.signal);
  }
  const resolve = () =>
    resolveAgentRoutePreflight(request.agentId, undefined, request.modelOverride, request.projectRootPath);
  const preflight = resolve();
  if (preflight.ok || !route || request.signal?.aborted || !unproven(route)) return { preflight, arrival };
  // A failed discovery leaves the catalog as it was; the second answer then names the same reason.
  await providerConnectionService.refreshProviderModels(route.providerId);
  return { preflight: resolve(), arrival };
}

/** The coded failure for a blocked route, named by what the person can do about it. */
export function executableRouteFailure(blocked: AgentRoutePreflightBlocked): AppError {
  const { diagnostic } = blocked;
  const overlay = blocked.overlayDiagnostics?.map(formatAgentManifestDiagnostic).join(' ') ?? '';
  const technical = `${diagnostic.technicalMessage ?? diagnostic.userMessage}${overlay ? ` ${overlay}` : ''}`;
  const code = ((): ErrorCode => {
    if (diagnostic.code === 'CONVERSATION_LLM_PROVIDER_UNAVAILABLE') {
      const provider = diagnostic.providerId ? settingsService.providerConnections.get(diagnostic.providerId) : null;
      return provider?.status === 'failed' ? 'PROVIDER_AUTH_EXPIRED' : 'PROVIDER_UNAVAILABLE';
    }
    const model =
      diagnostic.providerId && diagnostic.modelId ? listedModel(diagnostic.providerId, diagnostic.modelId) : undefined;
    const eligibility = model ? classifyAgentToolEligibility(model) : 'unavailable';
    if (eligibility === 'unsupported' || eligibility === 'no-adapter') return 'MODEL_TOOLS_UNSUPPORTED';
    if (eligibility === 'disabled' || eligibility === 'internal') return 'MODEL_DISABLED';
    return 'MODEL_UNAVAILABLE';
  })();
  return new AppError(code, technical);
}

/** `resolveExecutableRoute`, failing with the coded reason when the route cannot run. */
export async function requireExecutableRoute(request: ExecutableRouteRequest): Promise<AgentRoutePreflightOk> {
  const { preflight } = await resolveExecutableRoute(request);
  if (!preflight.ok) throw executableRouteFailure(preflight);
  return preflight;
}
