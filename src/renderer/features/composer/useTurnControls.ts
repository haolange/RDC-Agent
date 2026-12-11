import { useCallback, useEffect, useRef, useState } from 'react';
import { clampReasoningSelection } from '@shared/types/modelCapability';
import { composerNoSessionScopeKey, useComposerModelDraftStore } from '../../stores/composerModelDraftStore';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { buildInitialTurnControls, sanitizeTurnControls } from '../../lib/turnControlsUtils';
import {
  buildSessionTurnControlsKey,
  capabilityKeys,
  resolveTurnControlsForCapabilityChange,
  routeFingerprint,
} from '../../lib/turnControlHelpers';
import { resolvedCapability } from '../../lib/capabilityResolution';
import { useComposerEffectiveModel } from '../../hooks/useComposerEffectiveModel';
import { useEffectiveModelCapability } from './useEffectiveModelCapability';
import { isSessionTurnControlsSaving } from './sessionModelOverride';
import { useTurnControlsSave } from './useTurnControlsSave';
import type { CapabilityResolutionState } from '../../lib/capabilityResolution';
import type { SessionRecord } from '@shared/types/session';
import type { ConversationTurnControls } from '@shared/types/modelCapability';

export function useTurnControls(agentId: string, currentSession: SessionRecord | null) {
  const [turnControls, setTurnControlsState] = useState<ConversationTurnControls>(() => buildInitialTurnControls(null));
  const [capabilityState, setCapabilityState] = useState<CapabilityResolutionState>({ status: 'loading' });
  const turnControlsRef = useRef(turnControls);
  const controlsByCapabilityKeyRef = useRef<Record<string, ConversationTurnControls>>({});
  const setTurnControls = useCallback(
    (next: ConversationTurnControls | ((prev: ConversationTurnControls) => ConversationTurnControls)) => {
      const nextValue = typeof next === 'function' ? next(turnControlsRef.current) : next;
      turnControlsRef.current = nextValue;
      setTurnControlsState(nextValue);
    },
    [],
  );
  const getTurnControls = useCallback(() => turnControlsRef.current, []);
  const rememberControls = useCallback((key: string, controls: ConversationTurnControls) => {
    controlsByCapabilityKeyRef.current[key] = controls;
  }, []);
  const clearRememberedControls = useCallback(() => {
    controlsByCapabilityKeyRef.current = {};
  }, []);
  const settings = useAppSettingsStore((state) => state.settings);
  const agentReasoning = settings.agents.definitions.find((definition) => definition.id === agentId)?.reasoningLevel;
  const { effective, hasChoice, projectId } = useComposerEffectiveModel(agentId, currentSession);
  const clearedScope = useComposerModelDraftStore((state) => state.clearedScope);
  const lastClear = useRef(clearedScope);
  const lastChoice = useRef(hasChoice);
  const route = routeFingerprint(settings.llm.providers, effective?.providerId, effective?.modelId);
  const settingsHydrated = useAppSettingsStore((state) => state.hydrated);
  const sessionId = currentSession?.sessionId ?? null;
  const { saveState, saveControls } = useTurnControlsSave(sessionId);
  const sessionControls = currentSession?.turnControls ?? null;
  const resolved = resolvedCapability(capabilityState);
  const capability =
    resolved?.providerId === effective?.providerId && resolved?.modelId === effective?.modelId ? resolved : null;
  const lastSessionIdRef = useRef<string | null>(null);
  const lastCapabilityKeyRef = useRef<string | null>(null);
  const lastSessionControlsKeyRef = useRef<string>('none');
  const lastRouteIdentityRef = useRef<string | null>(null);
  const pendingSessionRestoreRef = useRef(false);
  const lastAgentRef = useRef<string | null>(null);
  const explicitReasoningRef = useRef(false);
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
  useEffect(() => {
    const sessionChanged = lastSessionIdRef.current !== sessionId;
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
      explicitReasoningRef.current = false;
    }
    if (!capability || !capabilityKey) {
      if (!sessionChanged && previousCapabilityKey) rememberControls(previousCapabilityKey, currentTurnControls);
      lastCapabilityKeyRef.current = null;
      if (
        sessionChanged ||
        sessionControlsChanged ||
        followReset ||
        (!hasChoice && !sessionControls && !explicitReasoningRef.current && agentReasoning)
      ) {
        pendingSessionRestoreRef.current = true;
        const initial = buildInitialTurnControls(null);
        setTurnControls(
          sessionControls ?? (!hasChoice && agentReasoning ? { ...initial, reasoningLevel: agentReasoning } : initial),
        );
      }
      lastSessionIdRef.current = sessionId;
      lastSessionControlsKeyRef.current = sessionControlsKey;
      return;
    }

    if (previousCapabilityKey && previousCapabilityKey !== capabilityKey && !sessionChanged) {
      rememberControls(previousCapabilityKey, currentTurnControls);
    }
    const rememberedControls = controlsByCapabilityKeyRef.current[capabilityKey];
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
    if (!sessionControls && !explicitReasoningRef.current && !hasChoice && agentReasoning) {
      nextControls = { ...nextControls, reasoningLevel: agentReasoning };
    }
    const originallyRequested =
      sessionChanged || sessionControlsChanged || pendingSessionRestoreRef.current
        ? (sessionControls ?? nextControls)
        : currentTurnControls;
    nextControls = preserveUnavailableAgentReasoning(originallyRequested, nextControls);
    setTurnControls(nextControls);
    pendingSessionRestoreRef.current = false;

    lastSessionIdRef.current = sessionId;
    lastCapabilityKeyRef.current = capabilityKey;
    lastRouteIdentityRef.current = routeIdentity;
    lastAgentRef.current = agentId;
    lastSessionControlsKeyRef.current = sessionControlsKey;
  }, [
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

  useEffect(() => {
    if (capability)
      setTurnControls((current) =>
        preserveUnavailableAgentReasoning(current, sanitizeTurnControls(current, capability)),
      );
  }, [capability, preserveUnavailableAgentReasoning, setTurnControls]);

  const updateTurnControls = useCallback(
    (patch: Partial<ConversationTurnControls>) => {
      if (!capability || !capabilityKey) return;
      if (patch.reasoningLevel !== undefined) explicitReasoningRef.current = true;
      const requested = { ...turnControlsRef.current, ...patch };
      const next = preserveUnavailableAgentReasoning(requested, sanitizeTurnControls(requested, capability));
      rememberControls(capabilityKey, next);
      setTurnControls(next);
      void saveControls(next);
    },
    [capability, capabilityKey, preserveUnavailableAgentReasoning, rememberControls, setTurnControls, saveControls],
  );
  const retrySave = useCallback(() => {
    void saveControls(turnControlsRef.current);
  }, [saveControls]);

  return {
    turnControls,
    getTurnControls,
    agentReasoning,
    capability,
    capabilityState,
    retryCapability,
    saveState,
    retrySave,
    updateTurnControls,
    setTurnControls: (next: ConversationTurnControls) => {
      if (!capability || !capabilityKey) return;
      explicitReasoningRef.current = true;
      const sanitized = preserveUnavailableAgentReasoning(next, sanitizeTurnControls(next, capability));
      rememberControls(capabilityKey, sanitized);
      setTurnControls(sanitized);
    },
  };
}
