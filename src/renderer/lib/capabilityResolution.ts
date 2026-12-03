import {
  classifyAgentToolEligibility,
  describeAgentToolIneligibility,
  type AgentToolEligibility,
} from '@shared/utils/agentToolCapability';
import type { EffectiveCatalogSnapshot, EffectiveModel } from '@shared/types/providerCapability';

/** Why the catalog itself rules the committed model out; each reason has its own words in the model menu. */
export type CapabilityUnavailableReason =
  'provider-unavailable' | 'model-disabled' | 'tools-unsupported' | 'model-unavailable';

/**
 * What the renderer's catalog copy says about the committed model. It words the model and effort menu and gates no
 * action: sending and approving a plan ask main, which confirms a model this copy has not proven yet.
 */
export type CapabilityResolutionState =
  | { status: 'unconfigured' }
  | { status: 'loading' }
  /** The catalog has not proven the model yet (absent, still unknown, or behind a failed discovery). */
  | { status: 'unconfirmed' }
  | { status: 'ready'; model: EffectiveModel }
  | { status: 'refreshing'; model: EffectiveModel }
  | { status: 'unavailable'; reason: CapabilityUnavailableReason; message: string }
  | { status: 'error'; message: string };

export interface ExpectedCapabilityRoute {
  providerId: string;
  modelId: string;
}

export function resolveCatalogCapability(
  expected: ExpectedCapabilityRoute,
  projection: { snapshot: EffectiveCatalogSnapshot | null; loading: boolean; error?: string } | undefined,
): CapabilityResolutionState {
  if (!projection) return { status: 'loading' };
  const snapshot = projection.snapshot;
  const model = snapshot?.models.find((entry) => entry.modelId === expected.modelId) ?? null;
  const next = classifyCatalogModel(expected, model, snapshot?.lastRefreshError);
  const inFlight = projection.loading || Boolean(snapshot?.refreshing);
  if (next.status === 'unconfirmed') {
    if (inFlight) return { status: 'loading' };
    return projection.error ? { status: 'error', message: projection.error } : next;
  }
  return next.status === 'ready' && inFlight ? { status: 'refreshing', model: next.model } : next;
}

export function resolvedCapability(state: CapabilityResolutionState): EffectiveModel | null {
  return state.status === 'ready' || state.status === 'refreshing' ? state.model : null;
}

/**
 * The committed model as one catalog snapshot lists it. Unknown availability, tools or budget, an absent entry, and an
 * "unavailable" that only a failed discovery put there (a rejected discovery marks every model unavailable) are not
 * verdicts: they read as unconfirmed, the same line main draws before it revalidates once.
 */
export function classifyCatalogModel(
  expected: ExpectedCapabilityRoute,
  model: EffectiveModel | null,
  lastRefreshError?: string,
): CapabilityResolutionState {
  if (!model) return { status: 'unconfirmed' };
  const eligibility = classifyAgentToolEligibility(model);
  const unavailable = (
    reason: CapabilityUnavailableReason,
    ineligible: Exclude<AgentToolEligibility, 'executable'>,
  ): CapabilityResolutionState => ({
    status: 'unavailable',
    reason,
    message:
      model.unavailableReason ??
      describeAgentToolIneligibility(ineligible, expected.providerId, expected.modelId).technicalMessage,
  });
  switch (eligibility) {
    case 'executable':
      return { status: 'ready', model };
    case 'availability-unknown':
    case 'tools-unknown':
    case 'budget-unknown':
      return { status: 'unconfirmed' };
    case 'unavailable':
      return lastRefreshError ? { status: 'unconfirmed' } : unavailable('model-unavailable', eligibility);
    case 'disabled':
    case 'internal':
      return unavailable('model-disabled', eligibility);
    case 'unsupported':
    case 'no-adapter':
      return unavailable('tools-unsupported', eligibility);
  }
}
