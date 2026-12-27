// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { catalogScopeKey, useEffectiveCatalogStore } from '../../stores/effectiveCatalogStore';
import { clearComposerDraftModel } from '../../stores/composerModelDraftStore';
import * as sessionWrites from './sessionModelOverride';
import { ComposerTurnControlsProvider, useComposerTurnControls } from './ComposerTurnControlsContext';
import type { CapabilityResolutionState } from '../../lib/capabilityResolution';
import type { EffectiveModel } from '@shared/types/providerCapability';
import type { SessionRecord } from '@shared/types/session';
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const agentDefaults = vi.hoisted(() => ({ reasoningLevel: undefined as 'high' | 'xhigh' | undefined }));
const capabilityHarness = vi.hoisted(() => ({
  current: { status: 'loading' } as CapabilityResolutionState,
  listeners: new Set<(state: CapabilityResolutionState) => void>(),
}));
function setTestCapabilityState(next: CapabilityResolutionState) {
  capabilityHarness.current = next;
  capabilityHarness.listeners.forEach((listener) => listener(next));
}
vi.mock('../../stores/appSettingsStore', () => ({
  useAppSettingsStore: (select: (state: unknown) => unknown) =>
    select({
      settings: {
        agents: { definitions: [{ id: 'general', reasoningLevel: agentDefaults.reasoningLevel }] },
        llm: { providers: [{ id: 'p', protocol: 'OpenAICompatibleChatCompletions', models: [] }] },
      },
      hydrated: true,
    }),
}));
vi.mock('../../hooks/useComposerEffectiveModel', () => ({
  useComposerEffectiveModel: (_agentId: string, current: SessionRecord | null) => ({
    effective: current?.modelOverride ?? { providerId: 'p', modelId: 'm' },
    hasChoice: Boolean(current?.modelOverride),
  }),
}));
vi.mock('./useEffectiveModelCapability', () => ({
  useEffectiveModelCapability: (
    _agentId: string,
    _route: unknown,
    _hydrated: boolean,
    setState: (state: CapabilityResolutionState) => void,
  ) => {
    useEffect(() => {
      capabilityHarness.listeners.add(setState);
      setState(capabilityHarness.current);
      return () => {
        capabilityHarness.listeners.delete(setState);
      };
    }, [setState]);
    return () => {};
  },
}));
const model: EffectiveModel = {
  providerId: 'p',
  modelId: 'm',
  label: 'Model',
  aliases: [],
  enabled: true,
  availability: 'available',
  presencePolicy: 'maintained',
  route: { protocol: 'OpenAICompatibleChatCompletions', source: 'catalog' },
  routeRevision: 'route',
  catalogRevision: 'catalog',
  defaultBudgetTokens: 1000,
  contextTiers: [
    {
      id: 'default',
      label: 'Default',
      maxPromptTokens: 1000,
      activation: { kind: 'implicit' },
      entitlement: 'granted',
    },
  ],
  controls: {
    reasoning: {
      kind: 'levels',
      supportsOff: false,
      levels: ['low', 'high'],
      defaultSelection: 'low',
      wireProfile: { kind: 'none' },
    },
    fast: { state: 'unsupported', fixedValue: false },
    maxContext: { state: 'unsupported', fixedValue: false },
  },
  toolCalling: { state: 'supported' },
  structuredOutput: { state: 'supported' },
  visionInput: { state: 'unsupported' },
  provenance: [],
};
const session = {
  sessionId: 's',
  turnControls: { reasoningLevel: 'low', maxContextMode: false, fastModel: false },
} as SessionRecord;
const latest = { controls: null as ReturnType<typeof useComposerTurnControls> | null };
function Consumer() {
  const controls = useComposerTurnControls();
  latest.controls = controls;
  return createElement(
    'button',
    { onClick: () => controls.updateTurnControls({ reasoningLevel: 'high' }) },
    controls.turnControls.reasoningLevel,
  );
}
it('starts from the Agent reasoning and retains an unavailable default until the user explicitly replaces it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  agentDefaults.reasoningLevel = 'high';
  setTestCapabilityState({ status: 'ready', model });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = () =>
    root.render(
      createElement(ComposerTurnControlsProvider, {
        agentId: 'general',
        currentSession: null,
        children: createElement(Consumer),
      }),
    );
  try {
    await act(async () => render());
    expect(host.textContent).toBe('high');
    await act(async () => latest.controls!.updateTurnControls({ reasoningLevel: 'low' }));
    expect(host.textContent).toBe('low');
    await act(async () => clearComposerDraftModel(null));
    expect(host.textContent).toBe('high');
    agentDefaults.reasoningLevel = 'xhigh';
    await act(async () => render());
    expect(latest.controls?.turnControls.reasoningLevel).toBe('xhigh');
    await act(async () => host.querySelector('button')!.click());
    expect(latest.controls?.turnControls.reasoningLevel).toBe('high');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    agentDefaults.reasoningLevel = undefined;
  }
});
it('preserves an edited effort across review revisions and return to the editor, and resets for another session', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setTestCapabilityState({ status: 'ready', model });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (key: string, currentSession = session) =>
    act(async () =>
      root.render(
        createElement(ComposerTurnControlsProvider, {
          agentId: 'debugger',
          currentSession,
          children: createElement(Consumer, { key }),
        }),
      ),
    );
  try {
    await render('review-1');
    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).toBe('high');
    await render('review-2');
    expect(host.textContent).toBe('high');
    await render('editor');
    expect(host.textContent).toBe('high');
    await render('other', { ...session, sessionId: 'other' });
    expect(host.textContent).toBe('low');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('restores persisted effort when a new session arrives while its capability is loading', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const selectableOffModel: EffectiveModel = {
    ...model,
    controls: {
      ...model.controls,
      reasoning: {
        kind: 'levels',
        supportsOff: true,
        levels: ['low', 'high'],
        defaultSelection: 'low',
        wireProfile: { kind: 'none' },
      },
    },
  };
  setTestCapabilityState({ status: 'ready', model: selectableOffModel });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (currentSession: SessionRecord | null) =>
    root.render(
      createElement(ComposerTurnControlsProvider, {
        agentId: 'general',
        currentSession,
        children: createElement(Consumer),
      }),
    );
  try {
    await act(async () => render(null));
    expect(host.textContent).toBe('low');
    await act(async () => {
      setTestCapabilityState({ status: 'loading' });
      render(session);
    });
    expect(latest.controls?.turnControls).toEqual(session.turnControls);
    await act(async () => setTestCapabilityState({ status: 'ready', model: selectableOffModel }));
    expect(host.textContent).toBe('low');
    // The next ordinary render must keep the restored choice instead of a temporary Off.
    await act(async () => render({ ...session }));
    expect(host.textContent).toBe('low');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('retains every conversation control through review remounts, refresh and the target Agent switch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const capable: EffectiveModel = {
    ...model,
    contextTiers: [
      ...model.contextTiers,
      { id: 'max', label: 'Max', maxPromptTokens: 2000, activation: { kind: 'implicit' }, entitlement: 'granted' },
    ],
    controls: {
      ...model.controls,
      fast: { state: 'fixed', fixedValue: true, entitlement: 'granted' },
      maxContext: { state: 'selectable', defaultValue: false, entitlement: 'granted', tierId: 'max' },
    },
  };
  const selected = { reasoningLevel: 'high' as const, fastModel: true, maxContextMode: true };
  const persisted = { ...session, modelOverride: { providerId: 'p', modelId: 'm' }, turnControls: selected };
  setTestCapabilityState({ status: 'loading' });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (agentId: string, key: string) =>
    root.render(
      createElement(ComposerTurnControlsProvider, {
        agentId,
        currentSession: persisted,
        children: createElement(Consumer, { key }),
      }),
    );
  try {
    await act(async () => render('debugger', 'editor'));
    expect(latest.controls?.turnControls).toEqual(selected);
    await act(async () => setTestCapabilityState({ status: 'ready', model: capable }));
    await act(async () => render('debugger', 'review'));
    await act(async () => render('debugger', 'review-revised'));
    await act(async () =>
      setTestCapabilityState({
        status: 'refreshing',
        model: { ...capable, catalogRevision: 'refreshed' },
      }),
    );
    await act(async () => render('general', 'editor'));
    expect(latest.controls?.turnControls).toEqual(selected);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps explicit model controls across Agents and resets an inherited effort when following again', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setTestCapabilityState({ status: 'ready', model });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (agentId: string, currentSession: SessionRecord) =>
    root.render(
      createElement(ComposerTurnControlsProvider, { agentId, currentSession, children: createElement(Consumer) }),
    );
  try {
    const chosen = { ...session, modelOverride: { providerId: 'p', modelId: 'm' } };
    await act(async () => render('general', chosen));
    await act(async () => render('analyzer', chosen));
    await act(async () => host.querySelector('button')!.click());
    expect(host.textContent).toBe('high');
    const approved = {
      ...chosen,
      turnControls: { reasoningLevel: 'high' as const, maxContextMode: false, fastModel: false },
    };
    await act(async () => render('analyzer', approved));
    await act(async () => render('general', approved));
    expect(host.textContent).toBe('high');
    const following = { ...session, modelOverride: null, turnControls: undefined };
    agentDefaults.reasoningLevel = 'high';
    await act(async () => render('general', chosen));
    expect(host.textContent).toBe('low');
    await act(async () => render('general', following));
    expect(host.textContent).toBe('high');
    await act(async () => render('analyzer', following));
    expect(host.textContent).toBe('low');
  } finally {
    agentDefaults.reasoningLevel = undefined;
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('uses the chosen route default for an unsupported inherited level and restores the Agent on clear', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  agentDefaults.reasoningLevel = 'xhigh';
  const target = { ...model, providerId: 'another', modelId: 'other' };
  const root = createRoot(document.createElement('div'));
  const render = (currentSession: SessionRecord, active: EffectiveModel) =>
    act(async () => {
      setTestCapabilityState({ status: 'ready', model: active });
      root.render(
        createElement(ComposerTurnControlsProvider, {
          agentId: 'general',
          currentSession,
          children: createElement(Consumer),
        }),
      );
    });
  const following = { ...session, turnControls: undefined };
  try {
    await render(following, model);
    expect(latest.controls?.getTurnControls().reasoningLevel).toBe('xhigh');
    await render({ ...following, modelOverride: { providerId: 'another', modelId: 'other' } }, target);
    expect(latest.controls?.getTurnControls().reasoningLevel).toBe('low');
    await render(following, model);
    expect(latest.controls?.getTurnControls().reasoningLevel).toBe('xhigh');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    agentDefaults.reasoningLevel = undefined;
  }
});

it('remembers the restored route when a different model is edited after reopening', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  const original = { providerId: 'p', modelId: 'm' };
  const other = { ...model, modelId: 'other' };
  const key = catalogScopeKey({ id: 'p', protocol: 'OpenAICompatibleChatCompletions' });
  const commit = vi.spyOn(sessionWrites, 'commitComposerModelChoice').mockResolvedValue({ ok: true });
  useEffectiveCatalogStore.setState({
    entries: {
      [key]: {
        loading: false,
        snapshot: {
          providerId: 'p',
          accountId: 'anonymous:p',
          protocol: 'OpenAICompatibleChatCompletions',
          catalogRevision: 'catalog',
          scopeGeneration: 'fixture',
          projectionVersion: 1,
          generatedAt: '2026-12-28T00:00:00Z',
          refreshing: false,
          stale: false,
          models: [model, other],
        },
      },
    },
  });
  const render = (active: EffectiveModel) =>
    act(async () => {
      setTestCapabilityState({ status: 'ready', model: active });
      root.render(
        createElement(ComposerTurnControlsProvider, {
          agentId: 'general',
          currentSession: { ...session, modelOverride: { ...original, modelId: active.modelId } },
          children: createElement(Consumer),
        }),
      );
    });
  try {
    await render(model);
    await render(other);
    await act(async () => latest.controls!.updateTurnControls({ reasoningLevel: 'high' }));
    await latest.controls!.chooseModel(original);
    expect(commit).toHaveBeenCalledWith(original, session.turnControls, session.sessionId, undefined);
  } finally {
    await act(async () => root.unmount());
    commit.mockRestore();
    useEffectiveCatalogStore.setState({ entries: {} });
    vi.unstubAllGlobals();
  }
});
