import { AppError } from '@shared/errors/appError';
import { resolveEnabledAgentDefinition } from '../../settings/agent-manifests/effectiveAgentSnapshot';
import {
  planEffectiveModelRequest,
  resolveEffectiveModel,
} from '../../settings/provider-catalog/EffectiveModelResolver';
import { resolveAgentRouteCapability } from '../capabilities/RouteCapabilityResolver';
import { assertClosingReviewRouteReady, createClosingReviewRoute } from '../orchestration/ReviewRoutes';
import { resolveCompactionPercentForProject } from '../context/compactionPercent';
import { settingsService } from '../../settings/settings-core/SettingsService';
import type { AgentRole } from '@shared/types/agent';
import type { ConversationTurnControls } from '@shared/types/modelCapability';
import type { SessionModelOverride } from '@shared/types/session';

/**
 * Fails, coded, unless the Agent can run on the model now: conversation's executable-route authority, which sits
 * above the agent runtime, so turn start and plan approval answer with the same function.
 */
export type ExecutableRouteCheck = (request: {
  agentId: AgentRole;
  modelOverride: SessionModelOverride | null;
  projectRootPath: string | null;
}) => Promise<SessionModelOverride>;

let executableRouteCheck: ExecutableRouteCheck | null = null;

/** Wired once by the process composition root (src/main/index.ts) before any approval runs. */
export function bindExecutableRouteCheck(check: ExecutableRouteCheck): void {
  executableRouteCheck = check;
}

/**
 * The Agent can run on the model and the controls plan into a request for it, as the next turn will check; and the
 * closing review the approved execution will need can run too, so a plan is never approved into work that cannot close.
 */
export async function assertSessionModelAndControls(
  agentId: AgentRole,
  model: SessionModelOverride | null,
  controls: ConversationTurnControls,
  projectRoot: string | null,
): Promise<void> {
  if (!executableRouteCheck)
    throw new Error('The executable-route check is not bound; src/main/index.ts binds it at startup.');
  const route = await executableRouteCheck({ agentId, modelOverride: model, projectRootPath: projectRoot });
  const planning = planEffectiveModelRequest({
    providerId: route.providerId,
    modelId: route.modelId,
    providers: settingsService.providerConnections,
    controls: model
      ? controls
      : { reasoningLevel: resolveEnabledAgentDefinition(agentId, projectRoot)?.reasoningLevel },
    compactionThresholdPercent: resolveCompactionPercentForProject(projectRoot),
  });
  if (!planning.ok) {
    throw new AppError(
      planning.code === 'CONSTRAINT_REJECTED' ? 'CONSTRAINT_REJECTED' : 'MODEL_UNAVAILABLE',
      planning.message,
    );
  }
  const providers = settingsService.providerConnections;
  const effectiveModel = resolveEffectiveModel(route.providerId, route.modelId, providers);
  if (!effectiveModel) throw new AppError('MODEL_UNAVAILABLE', `${route.providerId}/${route.modelId}`);
  const closingReview = createClosingReviewRoute(settingsService.snapshot().user.agentModels, {
    providerId: route.providerId,
    selectedModelId: route.modelId,
    requestPlan: planning.plan,
    routeCapability: resolveAgentRouteCapability(
      providers.get(route.providerId),
      route.modelId,
      effectiveModel,
      planning.plan,
    ),
    turnControls: planning.controls,
    projectRootPath: projectRoot,
  });
  await assertClosingReviewRouteReady(closingReview, route.providerId);
}
