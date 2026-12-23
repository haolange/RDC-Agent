import { LLM_PROVIDER_CATEGORY_DEFINITIONS, isLlmProviderProtocol } from '@shared/constants/llm';
import { getProviderSurfaceSummary } from '../../provider-catalog/ProviderCatalogRegistry';
import type { LlmProviderCategory, LlmProviderProtocol } from '@shared/types/settings';

export const PROVIDER_CATEGORIES: readonly LlmProviderCategory[] = LLM_PROVIDER_CATEGORY_DEFINITIONS.map(
  (entry) => entry.id,
);

export function normalizeProviderProtocol(provider: { id?: string; protocol?: unknown }): LlmProviderProtocol {
  const id = typeof provider.id === 'string' ? provider.id.trim() : '';
  const builtin = id ? getProviderSurfaceSummary(id) : null;
  if (builtin) {
    return builtin.routes.find((route) => route.default)?.protocol ?? builtin.routes[0].protocol;
  }

  if (isLlmProviderProtocol(provider.protocol)) {
    return provider.protocol;
  }

  throw new Error(`Provider ${id || '<unknown>'} has no explicit protocol.`);
}
