export interface CanonicalAgentModelId {
  providerId: string;
  modelId: string;
}

export const canonicalAgentModelId = (providerId: string, modelId: string): string =>
  providerId.trim() && modelId.trim() ? `${providerId.trim()}:${modelId.trim()}` : '';

export const splitCanonicalAgentModelId = (value: string): CanonicalAgentModelId | null => {
  const separator = value.indexOf(':');
  if (separator <= 0 || separator === value.length - 1) {
    return null;
  }
  const providerId = value.slice(0, separator).trim();
  const modelId = value.slice(separator + 1).trim();
  return providerId && modelId ? { providerId, modelId } : null;
};

export interface ResolvedAgentModel {
  route: CanonicalAgentModelId | null;
  reasoningLevel?: import('../types/modelCapability').ReasoningSelection;
  source: 'agent' | 'default' | 'none';
}

/** A binding's own fields where present, otherwise the default's, field by field. */
function resolveBinding(
  own: import('../types/settings').AgentModelBinding,
  fallback: import('../types/settings').AgentModelBinding,
): ResolvedAgentModel {
  const model = own.model ?? fallback.model;
  const reasoningLevel = own.reasoningLevel ?? fallback.reasoningLevel;
  return {
    route: model ? splitCanonicalAgentModelId(model) : null,
    ...(reasoningLevel ? { reasoningLevel } : {}),
    source: own.model ? 'agent' : fallback.model ? 'default' : 'none',
  };
}

/**
 * The model and reasoning level an Agent runs with: its own setting where present, otherwise the
 * default, field by field. Delegated children resolve their own Agent; nothing is inherited from a parent.
 */
export function resolveAgentModel(
  agentId: string,
  settings: import('../types/settings').AgentModelSettings,
): ResolvedAgentModel {
  return resolveBinding(settings.byAgent[agentId] ?? {}, settings.default);
}

/**
 * The model and reasoning level auto-review runs with: its own setting where present, otherwise the default, field
 * by field. It never follows the turn under review.
 */
export function resolvePermissionReviewModel(
  settings: import('../types/settings').AgentModelSettings,
): ResolvedAgentModel {
  return resolveBinding(settings.review ?? {}, settings.default);
}

/**
 * How the closing review of an approved investigation picks its model. Unlike every other binding it never follows
 * the default: absent, it uses the execution's own route; with only a reasoning level, the execution's model at that
 * level; with a model, that model at the bound level or the model's own default.
 */
export type ClosingReviewModelChoice =
  | { kind: 'follow-execution' }
  | { kind: 'execution-model'; reasoningLevel: import('../types/modelCapability').ReasoningSelection }
  | {
      kind: 'model';
      route: CanonicalAgentModelId | null;
      reasoningLevel?: import('../types/modelCapability').ReasoningSelection;
    };

export function resolveClosingReviewModel(
  settings: import('../types/settings').AgentModelSettings,
): ClosingReviewModelChoice {
  const binding = settings.closingReview ?? {};
  if (binding.model) {
    return {
      kind: 'model',
      route: splitCanonicalAgentModelId(binding.model),
      ...(binding.reasoningLevel ? { reasoningLevel: binding.reasoningLevel } : {}),
    };
  }
  return binding.reasoningLevel
    ? { kind: 'execution-model', reasoningLevel: binding.reasoningLevel }
    : { kind: 'follow-execution' };
}
