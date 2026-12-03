import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { isProviderExecutable } from '@shared/utils/providerExecutionAvailability';
import { catalogScopeKey, useEffectiveCatalogStore } from '../../stores/effectiveCatalogStore';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { type CapabilityResolutionState, resolveCatalogCapability } from '../../lib/capabilityResolution';
import type { LlmProviderProtocol } from '@shared/types/settings';

export function useEffectiveModelCapability(
  agentId: string,
  routeFingerprint: string,
  settingsHydrated: boolean,
  setCapabilityState: (state: CapabilityResolutionState) => void,
): () => void {
  const [providerId, modelId, accountId, protocol] = routeFingerprint.split('\u001f');
  const provider = useAppSettingsStore((state) =>
    state.settings.llm.providers.find((entry) => entry.id === providerId),
  );
  // A fingerprint without a protocol (no route yet) has no catalog to load; the scope still keys the store lookup.
  const resolvedProtocol = protocol || provider?.protocol;
  const scope = useMemo(
    () => ({
      id: providerId,
      activeAccountId: accountId || provider?.activeAccountId,
      protocol: (protocol || provider?.protocol) as LlmProviderProtocol,
    }),
    [providerId, accountId, protocol, provider?.protocol, provider?.activeAccountId],
  );
  const entry = useEffectiveCatalogStore((state) => state.entries[catalogScopeKey(scope)]);
  // Routes this hook already re-read once because the cached catalog had not proven the model.
  const confirmedRoutes = useRef(new Set<string>());
  useEffect(() => {
    if (settingsHydrated && providerId && modelId && resolvedProtocol) {
      void useEffectiveCatalogStore.getState().load(scope);
    }
  }, [settingsHydrated, providerId, modelId, resolvedProtocol, scope]);
  useLayoutEffect(() => {
    if (!settingsHydrated) return setCapabilityState({ status: 'loading' });
    if (!agentId || !providerId || !modelId) return setCapabilityState({ status: 'unconfigured' });
    if (!isProviderExecutable(provider))
      return setCapabilityState({
        status: 'unavailable',
        reason: 'provider-unavailable',
        message: 'Provider is disabled or disconnected.',
      });
    const next = resolveCatalogCapability({ providerId, modelId }, entry);
    setCapabilityState(next);
    // A cached catalog that has not proven the model is re-read once, silently, so the menu words fresh discovery;
    // sending never waits on this, main confirms the route itself.
    if ((next.status === 'unconfirmed' || next.status === 'error') && !confirmedRoutes.current.has(routeFingerprint)) {
      confirmedRoutes.current.add(routeFingerprint);
      if (resolvedProtocol) void useEffectiveCatalogStore.getState().load(scope, true);
    }
  }, [
    agentId,
    providerId,
    modelId,
    provider,
    routeFingerprint,
    settingsHydrated,
    entry,
    setCapabilityState,
    scope,
    resolvedProtocol,
  ]);
  return useCallback(() => {
    if (scope.id && resolvedProtocol) void useEffectiveCatalogStore.getState().load(scope, true);
  }, [scope, resolvedProtocol]);
}
