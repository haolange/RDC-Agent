import { getReasoningSelectionOrder, type ReasoningSelection } from '@shared/types/modelCapability';
import { buildInitialTurnControls, sanitizeTurnControls } from './turnControlsUtils';
import type { ConversationTurnControls } from '@shared/types/modelCapability';
import type { EffectiveModel } from '@shared/types/providerCapability';
import type { LlmProviderEntry } from '@shared/types/settings';

type SessionTurnControlsInput = ConversationTurnControls | null | undefined;

export function buildSessionTurnControlsKey(sessionControls: SessionTurnControlsInput): string {
  if (!sessionControls) return 'none';
  return JSON.stringify({
    reasoningLevel: sessionControls.reasoningLevel,
    maxContextMode: sessionControls.maxContextMode === true,
    fastModel: sessionControls.fastModel === true,
  });
}

export function controlsForModelChoice(
  target: EffectiveModel,
  remembered: ConversationTurnControls | undefined,
  preferred: ReasoningSelection | undefined,
): ConversationTurnControls {
  const control = target.controls.reasoning;
  const levels = getReasoningSelectionOrder(control);
  const reasoningLevel =
    [remembered?.reasoningLevel, preferred].find((level) => level !== undefined && levels.includes(level)) ??
    control.defaultSelection;
  return sanitizeTurnControls({ ...remembered, reasoningLevel }, target);
}

export function resolveTurnControlsForCapabilityChange(input: {
  previousCapabilityKey: string | null;
  nextCapabilityKey: string;
  sessionChanged: boolean;
  sessionControlsChanged: boolean;
  capability: EffectiveModel;
  sessionControls: SessionTurnControlsInput;
  currentControls: ConversationTurnControls;
  rememberedControls: ConversationTurnControls | undefined;
  sameModelRoute?: boolean;
}): ConversationTurnControls {
  const {
    previousCapabilityKey,
    nextCapabilityKey,
    sessionChanged,
    sessionControlsChanged,
    capability,
    sessionControls,
    rememberedControls,
  } = input;

  if (sessionChanged || sessionControlsChanged) {
    return sessionControls
      ? controlsForModelChoice(capability, sessionControls, undefined)
      : buildInitialTurnControls(capability);
  }
  if (input.sameModelRoute || previousCapabilityKey === nextCapabilityKey)
    return controlsForModelChoice(capability, input.currentControls, undefined);
  return controlsForModelChoice(
    capability,
    rememberedControls ?? (previousCapabilityKey === null ? (sessionControls ?? undefined) : undefined),
    undefined,
  );
}

/**
 * Identity of the route a model resolves to (provider, model, account, protocol, preferred route option); a change
 * means its capability must be resolved again. Empty while no model is chosen or its provider is unknown.
 */
export function routeFingerprint(
  providers: readonly LlmProviderEntry[],
  providerId?: string,
  modelId?: string,
): string {
  const provider = providerId ? providers.find((entry) => entry.id === providerId) : null;
  if (!providerId || !modelId || !provider) return '';
  const preference = provider.models.find((entry) => entry.id === modelId);
  return [
    providerId,
    modelId,
    provider.activeAccountId ?? `anonymous:${provider.id}`,
    provider.protocol,
    preference?.preferredRouteOptionId ?? '',
  ].join('\u001f');
}

export function modelRouteIdentity(capability: EffectiveModel): string {
  return JSON.stringify([capability.providerId, capability.modelId, capability.route.protocol]);
}

/**
 * The keys a capability is remembered under: the Agent's resolved route with its catalog and route revisions, and the
 * model route alone (provider, model, protocol), which survives a revision change.
 */
export function capabilityKeys(
  agentId: string,
  capability: EffectiveModel | null,
): { capabilityKey: string | null; routeIdentity: string | null } {
  if (!capability) return { capabilityKey: null, routeIdentity: null };
  const routeIdentity = modelRouteIdentity(capability);
  return {
    capabilityKey: `${agentId}:${routeIdentity}:${capability.catalogRevision}:${capability.routeRevision}`,
    routeIdentity,
  };
}
