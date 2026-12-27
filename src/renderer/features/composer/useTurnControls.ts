import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { clampReasoningSelection } from '@shared/types/modelCapability';
import { composerNoSessionScopeKey, useComposerModelDraftStore } from '../../stores/composerModelDraftStore';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { buildInitialTurnControls, sanitizeTurnControls } from '../../lib/turnControlsUtils';
import {
  buildSessionTurnControlsKey,
  capabilityKeys,
  controlsForModelChoice,
  modelRouteIdentity,
  resolveTurnControlsForCapabilityChange,
  routeFingerprint,
} from '../../lib/turnControlHelpers';
import { catalogScopeKey, useEffectiveCatalogStore } from '../../stores/effectiveCatalogStore';
import { resolveCatalogCapability, resolvedCapability } from '../../lib/capabilityResolution';
import { useComposerEffectiveModel } from '../../hooks/useComposerEffectiveModel';
import { useEffectiveModelCapability } from './useEffectiveModelCapability';
import { commitComposerModelChoice, isSessionTurnControlsSaving } from './sessionModelOverride';
import { useTurnControlsSave } from './useTurnControlsSave';
import type { CapabilityResolutionState } from '../../lib/capabilityResolution';
import type { SessionRecord, SessionModelOverride } from '@shared/types/session';
import type { ConversationTurnControls } from '@shared/types/modelCapability';

export function useTurnControls(agentId: string, currentSession: SessionRecord | null) {
  const [turnControls, setTurnControlsState] = useState<ConversationTurnControls>(() => buildInitialTurnControls(null));
  const [capabilityState, setCapabilityState] = useState<CapabilityResolutionState>({ status: 'loading' });
  const turnControlsRef = useRef(turnControls);
  const controlsByRouteRef = useRef<Record<string, ConversationTurnControls>>({});
  const setTurnControls = useCallback((next: ConversationTurnControls) => {
    turnControlsRef.current = next;
    setTurnControlsState(next);
  }, []);
  const getTurnControls = useCallback(() => turnControlsRef.current, []);
  const rememberControls = useCallback((key: string, controls: ConversationTurnControls) => {
    controlsByRouteRef.current[key] = controls;
  }, []);
  const clearRememberedControls = useCallback(() => {
    controlsByRouteRef.current = {};
  }, []);
  const settings = useAppSettingsStore((state) => state.settings);
  const configuredReasoning = settings.agents.definitions.find(
    (definition) => definition.id === agentId,
  )?.reasoningLevel;
  const { effective, hasChoice, projectId, draftControls } = useComposerEffectiveModel(agentId, currentSession);
  const agentReasoning = hasChoice ? undefined : configuredReasoning;
  const clearedScope = useComposerModelDraftStore((state) => state.clearedScope);
  const lastClear = useRef(clearedScope);
  const lastChoice = useRef(hasChoice);
  const route = routeFingerprint(settings.llm.providers, effective?.providerId, effective?.modelId);
  const settingsHydrated = useAppSettingsStore((state) => state.hydrated);
  const sessionId = currentSession?.sessionId ?? null;
  const { saveState, saveControls } = useTurnControlsSave(sessionId);
  const sessionControls = currentSession?.turnControls ?? draftControls ?? null;
  const resolved = resolvedCapability(capabilityState);
  const capability =
    resolved?.providerId === effective?.providerId && resolved?.modelId === effective?.modelId ? resolved : null;
  const scope = sessionId ?? composerNoSessionScopeKey(projectId);
  const lastScopeRef = useRef<string | null>(null);
  const lastCapabilityKeyRef = useRef<string | null>(null);
  const lastSessionControlsKeyRef = useRef<string>('none');
  const lastRouteIdentityRef = useRef<string | null>(null);
  const pendingSessionRestoreRef = useRef(false);
  const lastAgentRef = useRef<string | null>(null);
  const explicitReasoningRef = useRef<ConversationTurnControls['reasoningLevel'] | undefined>(undefined);
  const retryCapability = useEffectiveModelCapability(agentId, route, settingsHydrated, setCapabilityState);

  const { capabilityKey, routeIdentity } = capabilityKeys(agentId, capability);
  const sessionControlsKey = buildSessionTurnControlsKey(sessionControls);
  const preserveUnavailableAgentReasoning = useCallback(
    (requested: ConversationTurnControls, normalized: ConversationTurnControls) => {
      const control = capability?.controls.reasoning;
      return agentReasoning &&
        requested.reasoningLevel === agentReasoning &&
        control &&
        (control.kind === 'unknown' || clampReasoningSelection(agentReasoning, control) !== agentReasoning)
        ? { ...normalized, reasoningLevel: agentReasoning }
        : normalized;
    },
    [agentReasoning, capability],
  );
  useLayoutEffect(() => {
    const sessionChanged = lastScopeRef.current !== scope;
    const agentChanged = lastAgentRef.current !== agentId;
    const sessionControlsChanged =
      lastSessionControlsKeyRef.current !== sessionControlsKey &&
      !(sessionId && isSessionTurnControlsSaving(sessionId));
    const previousCapabilityKey = lastCapabilityKeyRef.current;
    const currentTurnControls = turnControlsRef.current;

    const draftReset =
      !sessionId && lastClear.current !== clearedScope && clearedScope?.key === composerNoSessionScopeKey(projectId);
    lastClear.current = clearedScope;
    const followReset =
      !hasChoice && (lastChoice.current || draftReset || agentChanged || (sessionControlsChanged && !sessionControls));
    lastChoice.current = hasChoice;
    if (sessionChanged || followReset) {
      clearRememberedControls();
      lastRouteIdentityRef.current = null;
      explicitReasoningRef.current = sessionControls?.reasoningLevel;
    }
    if (!capability || !capabilityKey) {
      lastCapabilityKeyRef.current = null;
      if (
        sessionChanged ||
        sessionControlsChanged ||
        followReset ||
        (!sessionControls && !explicitReasoningRef.current && agentReasoning)
      ) {
        pendingSessionRestoreRef.current = true;
        const initial = buildInitialTurnControls(null);
        setTurnControls(sessionControls ?? (agentReasoning ? { ...initial, reasoningLevel: agentReasoning } : initial));
      }
      lastScopeRef.current = scope;
      lastSessionControlsKeyRef.current = sessionControlsKey;
      return;
    }

    // A restored selection is already a preference for the first resolved route, even before a slider edit.
    if (hasChoice && sessionControls && routeIdentity && !lastRouteIdentityRef.current) {
      rememberControls(routeIdentity, sessionControls);
    }
    const rememberedControls = routeIdentity ? controlsByRouteRef.current[routeIdentity] : undefined;
    let nextControls = resolveTurnControlsForCapabilityChange({
      previousCapabilityKey,
      nextCapabilityKey: capabilityKey,
      sessionChanged: sessionChanged || followReset,
      sessionControlsChanged: sessionControlsChanged || pendingSessionRestoreRef.current,
      capability,
      sessionControls,
      currentControls: currentTurnControls,
      rememberedControls,
      sameModelRoute: lastRouteIdentityRef.current === routeIdentity,
    });
    if (!sessionControls && !explicitReasoningRef.current && agentReasoning) {
      nextControls = { ...nextControls, reasoningLevel: agentReasoning };
    }
    const originallyRequested =
      sessionChanged || sessionControlsChanged || pendingSessionRestoreRef.current
        ? (sessionControls ?? nextControls)
        : currentTurnControls;
    nextControls = preserveUnavailableAgentReasoning(originallyRequested, nextControls);
    setTurnControls(nextControls);
    pendingSessionRestoreRef.current = false;

    lastScopeRef.current = scope;
    lastCapabilityKeyRef.current = capabilityKey;
    lastRouteIdentityRef.current = routeIdentity;
    lastAgentRef.current = agentId;
    lastSessionControlsKeyRef.current = sessionControlsKey;
  }, [
    scope,
    sessionId,
    hasChoice,
    projectId,
    clearedScope,
    agentId,
    agentReasoning,
    preserveUnavailableAgentReasoning,
    sessionControlsKey,
    sessionControls,
    capability,
    capabilityKey,
    routeIdentity,
    setTurnControls,
    rememberControls,
    clearRememberedControls,
  ]);

  const chooseModel = (model: SessionModelOverride) => {
    const provider = settings.llm.providers.find((entry) => entry.id === model.providerId);
    const entry = provider && useEffectiveCatalogStore.getState().entries[catalogScopeKey(provider)];
    const target = resolvedCapability(resolveCatalogCapability(model, entry));
    if (!target) return Promise.resolve({ ok: false });
    const targetRoute = modelRouteIdentity(target);
    const remembered =
      targetRoute === routeIdentity && hasChoice ? turnControlsRef.current : controlsByRouteRef.current[targetRoute];
    const preferred = explicitReasoningRef.current ?? configuredReasoning;
    const controls = controlsForModelChoice(target, remembered, preferred);
    return commitComposerModelChoice(model, controls, sessionId, projectId);
  };

  const updateTurnControls = useCallback(
    (patch: Partial<ConversationTurnControls>) => {
      if (!capability || !routeIdentity) return;
      if (patch.reasoningLevel !== undefined) explicitReasoningRef.current = patch.reasoningLevel;
      const requested = { ...turnControlsRef.current, ...patch };
      const next = preserveUnavailableAgentReasoning(requested, sanitizeTurnControls(requested, capability));
      rememberControls(routeIdentity, next);
      setTurnControls(next);
      void saveControls(next);
    },
    [capability, routeIdentity, preserveUnavailableAgentReasoning, rememberControls, setTurnControls, saveControls],
  );
  const retrySave = useCallback(() => {
    void saveControls(turnControlsRef.current);
  }, [saveControls]);

  return {
    turnControls,
    getTurnControls,
    chooseModel,
    agentReasoning,
    capability,
    capabilityState,
    retryCapability,
    saveState,
    retrySave,
    updateTurnControls,
  };
}
