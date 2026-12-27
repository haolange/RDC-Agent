import { describe, expect, it } from 'vitest';
import { buildInitialTurnControls } from '../../lib/turnControlsUtils';
import {
  controlsForModelChoice,
  buildSessionTurnControlsKey,
  resolveTurnControlsForCapabilityChange,
} from '../../lib/turnControlHelpers';
import type { ConversationTurnControls } from '@shared/types/modelCapability';
import type { EffectiveModel } from '@shared/types/providerCapability';

const limitedLevelsCapability: EffectiveModel = {
  providerId: 'deepseek',
  modelId: 'deepseek-v4-flash',
  label: 'DeepSeek',
  aliases: [],
  enabled: true,
  route: { protocol: 'OpenAICompatibleChatCompletions', baseUrl: 'https://example.test', source: 'catalog' },
  availability: 'available',
  presencePolicy: 'maintained',
  contextTiers: [
    {
      id: 'default',
      label: 'Default',
      maxPromptTokens: 128_000,
      activation: { kind: 'implicit' },
      entitlement: 'granted',
    },
  ],
  defaultBudgetTokens: 128_000,
  controls: {
    reasoning: {
      kind: 'levels',
      supportsOff: true,
      levels: ['high', 'max'],
      defaultSelection: 'high',
      wireProfile: { kind: 'none' },
    },
    fast: { state: 'unsupported', fixedValue: false },
    maxContext: { state: 'unsupported', fixedValue: false },
  },
  toolCalling: { state: 'supported' },
  visionInput: { state: 'unsupported' },
  structuredOutput: { state: 'supported' },
  provenance: [],
};

const noMaxCapability: EffectiveModel = {
  ...limitedLevelsCapability,
  providerId: 'openai',
  modelId: 'gpt-5.5',
  controls: {
    ...limitedLevelsCapability.controls,
    reasoning: {
      kind: 'levels',
      supportsOff: true,
      levels: ['low', 'medium', 'high', 'xhigh'],
      defaultSelection: 'medium',
      wireProfile: { kind: 'none' },
    },
  },
};

const maxControls: ConversationTurnControls = {
  reasoningLevel: 'max',
  maxContextMode: false,
  fastModel: false,
};

describe('useTurnControls sync guards', () => {
  it('honors only supported choices, in route, explicit preference and target default order', () => {
    expect(
      controlsForModelChoice(noMaxCapability, { ...maxControls, reasoningLevel: 'low' }, 'high').reasoningLevel,
    ).toBe('low');
    expect(controlsForModelChoice(noMaxCapability, maxControls, 'high').reasoningLevel).toBe('high');
    expect(controlsForModelChoice(noMaxCapability, undefined, 'max').reasoningLevel).toBe('medium');
    expect(controlsForModelChoice(limitedLevelsCapability, undefined, 'off').reasoningLevel).toBe('off');
  });
  it.each([
    ['toggle', 'off'],
    ['none', 'off'],
    ['unknown', 'off'],
    ['always-on', 'on'],
  ] as const)(
    'respects a %s control without translating a named effort to a different level',
    (kind, defaultSelection) => {
      const target = {
        ...noMaxCapability,
        controls: {
          ...noMaxCapability.controls,
          reasoning: {
            ...noMaxCapability.controls.reasoning,
            kind,
            levels: [],
            defaultSelection,
          },
        },
      };
      expect(controlsForModelChoice(target, undefined, 'high').reasoningLevel).toBe(defaultSelection);
    },
  );

  it('restores session controls when the first committed capability resolves', () => {
    const persistedControls = {
      reasoningLevel: 'off',
      maxContextMode: false,
      fastModel: false,
    } as const;
    const sessionControlsKey = buildSessionTurnControlsKey(persistedControls);

    expect(sessionControlsKey).toBe('{"reasoningLevel":"off","maxContextMode":false,"fastModel":false}');
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: null,
        nextCapabilityKey: 'ask:deepseek:deepseek-v4-flash',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: limitedLevelsCapability,
        sessionControls: persistedControls,
        currentControls: buildInitialTurnControls(null),
        rememberedControls: undefined,
      }),
    ).toEqual({
      reasoningLevel: 'off',
      maxContextMode: false,
      fastModel: false,
    });
  });

  it('tracks only canonical reasoning values in the persisted session fingerprint', () => {
    expect(
      buildSessionTurnControlsKey({
        reasoningLevel: 'max',
        maxContextMode: true,
        fastModel: false,
      }),
    ).toBe('{"reasoningLevel":"max","maxContextMode":true,"fastModel":false}');
  });

  it('keeps session controls when capability first resolves', () => {
    const sessionControls = {
      reasoningLevel: 'off' as const,
      maxContextMode: false,
      fastModel: false,
    };
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: null,
        nextCapabilityKey: 'ask:deepseek:deepseek-v4-flash',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: limitedLevelsCapability,
        sessionControls,
        currentControls: buildInitialTurnControls(null),
        rememberedControls: undefined,
      }),
    ).toEqual({
      reasoningLevel: 'off',
      maxContextMode: false,
      fastModel: false,
    });
  });

  it('restores remembered controls when switching back to a model', () => {
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: 'ask:openai:gpt-5.5',
        nextCapabilityKey: 'ask:deepseek:deepseek-v4-flash',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: limitedLevelsCapability,
        sessionControls: { reasoningLevel: 'off', maxContextMode: false, fastModel: false },
        currentControls: {
          reasoningLevel: 'xhigh',
          maxContextMode: false,
          fastModel: false,
        },
        rememberedControls: maxControls,
      }),
    ).toEqual(maxControls);
  });

  it('retains user effort when metadata changes within the same model route', () => {
    const current = { reasoningLevel: 'low' as const, maxContextMode: false, fastModel: false };
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: 'general:provider:model:old-revision',
        nextCapabilityKey: 'general:provider:model:new-revision',
        sessionChanged: false,
        sessionControlsChanged: false,
        sameModelRoute: true,
        capability: noMaxCapability,
        sessionControls: null,
        currentControls: current,
        rememberedControls: undefined,
      }),
    ).toEqual(current);
  });

  it('keeps restored effort when session hydration selects another agent on the same provider route', () => {
    const selected = { reasoningLevel: 'low' as const, maxContextMode: false, fastModel: false };
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: 'general:provider:model:revision',
        nextCapabilityKey: 'optimizer:provider:model:revision',
        sessionChanged: false,
        sessionControlsChanged: false,
        sameModelRoute: true,
        capability: noMaxCapability,
        sessionControls: selected,
        currentControls: selected,
        rememberedControls: undefined,
      }),
    ).toEqual(selected);
  });

  it('restores the current selection after a temporary capability loading state', () => {
    const selected = { reasoningLevel: 'low' as const, maxContextMode: false, fastModel: false };
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: null,
        nextCapabilityKey: 'route',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: noMaxCapability,
        sessionControls: null,
        currentControls: buildInitialTurnControls(null),
        rememberedControls: selected,
      }),
    ).toEqual(selected);
  });

  it('uses model defaults instead of stale session controls on pure model switch', () => {
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: 'ask:deepseek:deepseek-v4-flash',
        nextCapabilityKey: 'ask:openai:gpt-5.5',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: noMaxCapability,
        sessionControls: maxControls,
        currentControls: maxControls,
        rememberedControls: undefined,
      }),
    ).toEqual({
      reasoningLevel: 'medium',
      maxContextMode: false,
      fastModel: false,
    });
  });

  it('keeps review choices through target handoff after transient capability loading', () => {
    const selected = { reasoningLevel: 'low' as const, maxContextMode: false, fastModel: true };
    const result = resolveTurnControlsForCapabilityChange({
      previousCapabilityKey: null,
      nextCapabilityKey: 'general:route',
      sessionChanged: false,
      sessionControlsChanged: false,
      sameModelRoute: true,
      capability: noMaxCapability,
      sessionControls: maxControls,
      currentControls: selected,
      rememberedControls: undefined,
    });
    expect(result.reasoningLevel).toBe('low');
    expect(result.maxContextMode).toBe(false);
  });

  it('uses the target default when neither the remembered nor the current effort is supported', () => {
    expect(
      resolveTurnControlsForCapabilityChange({
        previousCapabilityKey: 'ask:deepseek:deepseek-v4-flash',
        nextCapabilityKey: 'ask:openai:gpt-5.5',
        sessionChanged: false,
        sessionControlsChanged: false,
        capability: noMaxCapability,
        sessionControls: null,
        currentControls: maxControls,
        rememberedControls: maxControls,
      }),
    ).toEqual({
      reasoningLevel: 'medium',
      maxContextMode: false,
      fastModel: false,
    });
  });
});
