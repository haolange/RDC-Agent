import { create } from 'zustand';
import { buildComposerSessionScopeKey } from '../lib/composerSessionScope';
import type { SessionModelOverride } from '@shared/types/session';

import type { ConversationTurnControls } from '@shared/types/modelCapability';

interface ModelDraft {
  model: SessionModelOverride;
  turnControls: ConversationTurnControls;
}

/** What the person chose in a project's Composer before its first session exists; the first turn writes it to the session. */
interface ComposerModelDraftState {
  clearedScope: { key: string } | null;
  draftByScope: Record<string, ModelDraft>;
  agentDraftByScope: Record<string, string>;
  setDraft: (scopeKey: string, draft: ModelDraft) => void;
  clearDraft: (scopeKey: string) => void;
  setAgentDraft: (scopeKey: string, agentId: string | null) => void;
  reset: () => void;
}

export const useComposerModelDraftStore = create<ComposerModelDraftState>((set) => ({
  clearedScope: null,
  draftByScope: {},
  agentDraftByScope: {},
  setDraft: (scopeKey, draft) =>
    set((state) => ({
      draftByScope: { ...state.draftByScope, [scopeKey]: draft },
    })),
  clearDraft: (scopeKey) =>
    set((state) => {
      const next = { ...state.draftByScope };
      delete next[scopeKey];
      return { draftByScope: next, clearedScope: { key: scopeKey } };
    }),
  setAgentDraft: (scopeKey, agentId) =>
    set((state) => {
      const next = { ...state.agentDraftByScope };
      if (agentId) next[scopeKey] = agentId;
      else delete next[scopeKey];
      return { agentDraftByScope: next };
    }),
  reset: () => set({ clearedScope: null, draftByScope: {}, agentDraftByScope: {} }),
}));

export function composerNoSessionScopeKey(projectId: string | null | undefined): string {
  return buildComposerSessionScopeKey(projectId, null);
}

export function readComposerDraftModel(projectId: string | null | undefined): SessionModelOverride | null {
  return useComposerModelDraftStore.getState().draftByScope[composerNoSessionScopeKey(projectId)]?.model ?? null;
}

export function writeComposerDraftModel(
  projectId: string | null | undefined,
  model: SessionModelOverride,
  turnControls: ConversationTurnControls,
): void {
  useComposerModelDraftStore.getState().setDraft(composerNoSessionScopeKey(projectId), { model, turnControls });
}

export function clearComposerDraftModel(projectId: string | null | undefined): void {
  useComposerModelDraftStore.getState().clearDraft(composerNoSessionScopeKey(projectId));
}

export function readComposerDraftAgent(projectId: string | null | undefined): string | null {
  return useComposerModelDraftStore.getState().agentDraftByScope[composerNoSessionScopeKey(projectId)] ?? null;
}

export function writeComposerDraftAgent(projectId: string | null | undefined, agentId: string | null): void {
  useComposerModelDraftStore.getState().setAgentDraft(composerNoSessionScopeKey(projectId), agentId);
}
