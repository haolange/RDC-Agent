import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { compileProviderCatalog } from '../../provider-catalog/catalogCompiler';
import { loadProviderCatalogManifestInput } from '../../provider-catalog/manifestLoader';
import {
  applyAnthropicReasoning,
  applyOpenAiCompatibleReasoning,
  buildOpenAiResponsesReasoning,
} from '../../agent-runtime/providers/reasoningWire';
import { applyRequestPlanBody } from '../../agent-runtime/providers/requestPlanWire';
import { planModelRequest } from './RequestPlanner';
import type { LlmProviderProtocol } from '@shared/types/settings';
import type { EffectiveModel, RequestPlan } from '@shared/types/providerCapability';

const catalog = compileProviderCatalog(
  loadProviderCatalogManifestInput(resolve(__dirname, '../../../shared/provider-catalog/manifests')),
);

function effective(providerId: string, modelId: string, protocol?: LlmProviderProtocol): EffectiveModel {
  const surface = catalog.surfaces.get(providerId)!.surface;
  const definition = surface.models.find((model) => model.modelId === modelId)!;
  const route = surface.routes.find((entry) => entry.protocol === (protocol ?? definition.route.protocol))!;
  const overlay = surface.protocolOverrides.find((entry) => entry.modelId === modelId && entry.protocol === protocol);
  const reasoning = overlay?.patch.controls?.reasoning ?? definition.controls.reasoning;
  return {
    ...definition,
    providerId,
    enabled: true,
    availability: 'available',
    provenance: [],
    route: { ...route, source: 'catalog' },
    routeOptions: undefined,
    controls: {
      ...definition.controls,
      reasoning: { ...reasoning, defaultSelection: reasoning.defaultSelection ?? 'off' },
    },
  } as EffectiveModel;
}

function wire(plan: RequestPlan): Record<string, unknown> {
  const body: Record<string, unknown> = { model: plan.effectiveModelId };
  applyAnthropicReasoning(body, plan.reasoningWire, null);
  applyOpenAiCompatibleReasoning(body, plan.reasoningWire);
  Object.assign(body, buildOpenAiResponsesReasoning(plan.reasoningWire, null));
  return applyRequestPlanBody(body, plan);
}

describe('reviewed provider catalog request paths', () => {
  for (const modelId of ['deepseek-flash']) {
    for (const protocol of ['OpenAIResponses', 'OpenAICompatibleChatCompletions', 'AnthropicMessages'] as const) {
      it(`${modelId} maps on/off through ${protocol}`, () => {
        const model = effective('deepseek', modelId, protocol);
        for (const level of ['off', 'low', 'high', 'max'] as const) {
          const result = planModelRequest({ model, controls: { reasoningLevel: level } });
          expect(result.ok).toBe(true);
          if (!result.ok) throw new Error(result.message);
          const body = wire(result.plan);
          if (protocol === 'OpenAIResponses') {
            expect(body.reasoning).toEqual({ effort: level === 'off' ? 'none' : level });
            expect(result.plan.executionIdentity.stateMode).toBe('local-stateless');
          } else {
            expect(body.thinking).toEqual({ type: level === 'off' ? 'disabled' : 'enabled' });
            if (level !== 'off') {
              if (protocol === 'AnthropicMessages') expect(body.output_config).toEqual({ effort: level });
              else expect(body.reasoning_effort).toBe(level);
            }
          }
        }
        expect(model.visionInput.state).toBe('supported');
      });
    }
  }

  it('activates Grok 4.7 Fast independently on xAI and Grok OAuth routes', () => {
    const direct = planModelRequest({ model: effective('xai', 'grok-4.7'), controls: { fastModel: true } });
    expect(direct.ok).toBe(true);
    if (!direct.ok) throw new Error(direct.message);
    expect(wire(direct.plan).service_tier).toBe('priority');
    const subscription = effective('grok-account', 'grok-4.7');
    expect(planModelRequest({ model: subscription, controls: { fastModel: true } }).ok).toBe(false);
    subscription.controls.fast = { state: 'selectable', defaultValue: false, entitlement: 'granted' };
    const target = effective('grok-account', 'grok-4.7-build-fast');
    const account = planModelRequest({
      model: subscription,
      catalogModels: [subscription, target],
      controls: { fastModel: true },
    });
    expect(account.ok).toBe(true);
    if (!account.ok) throw new Error(account.message);
    expect(account.plan.fastMode).toBe(true);
    expect(account.plan.effectiveModelId).toBe('grok-4.7-build-fast');
    expect(wire(account.plan)).not.toHaveProperty('service_tier');
  });

  it('keeps GPT-6 Fast scoped to supported OpenAI routes and Codex account bindings', () => {
    for (const surfaceId of ['openai', 'openai-us']) {
      for (const modelId of ['gpt-6-sol', 'gpt-6-luna']) {
        const result = planModelRequest({ model: effective(surfaceId, modelId), controls: { fastModel: true } });
        expect(result.ok, `${surfaceId}/${modelId}`).toBe(true);
        if (!result.ok) throw new Error(result.message);
        expect(result.plan.fastMode).toBe(true);
        expect(wire(result.plan).service_tier).toBe('priority');
      }
    }

    for (const modelId of ['gpt-6-sol', 'gpt-6-luna']) {
      const result = planModelRequest({ model: effective('chatgpt-account', modelId), controls: { fastModel: true } });
      expect(result.ok, `chatgpt-account/${modelId}`).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.plan.fastMode).toBe(true);
      expect(wire(result.plan).service_tier).toBe('priority');
    }

    for (const modelId of ['gpt-6-sol', 'gpt-6-luna']) {
      const result = planModelRequest({ model: effective('openai-eu', modelId), controls: { fastModel: true } });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.plan.fastMode).toBe(false);
      expect(wire(result.plan)).not.toHaveProperty('service_tier');
    }
  });

  it('sends GPT-6.1 Sol low on the Codex account route with its account budget', () => {
    const model = effective('chatgpt-account', 'gpt-6.1-sol');
    expect(model.defaultBudgetTokens).toBe(500_000);
    expect(model.controls.fast).toMatchObject({ state: 'selectable', defaultValue: false });
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const result = planModelRequest({ model, controls: { reasoningLevel: level } });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(wire(result.plan)).toMatchObject({ model: 'gpt-6.1-sol', reasoning: { effort: level } });
      expect(wire(result.plan)).not.toHaveProperty('service_tier');
    }
    const fast = planModelRequest({ model, controls: { reasoningLevel: 'low', fastModel: true } });
    expect(fast.ok).toBe(true);
    if (!fast.ok) throw new Error(fast.message);
    expect(wire(fast.plan).service_tier).toBe('priority');
  });

  for (const modelId of ['gpt-6.2-astra', 'gpt-6.3-astra']) {
    it.each(['openai', 'openai-us', 'openai-eu'])(modelId + ' uses Responses with Fast on %s', (surfaceId) => {
      const model = effective(surfaceId, modelId);
      expect(model.route.protocol).toBe('OpenAIResponses');
      expect(model.contextTiers[0]).toMatchObject({
        maxPromptTokens: 922_000,
        maxOutputTokens: 128_000,
        maxTotalTokens: 1_050_000,
      });
      const result = planModelRequest({ model, controls: { reasoningLevel: 'xhigh', fastModel: true } });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(wire(result.plan)).toMatchObject({
        model: modelId,
        reasoning: { effort: 'xhigh' },
        service_tier: 'fast',
      });
    });
  }

  for (const providerId of ['anthropic', 'claude-account', 'google-vertex-anthropic', 'opencode-zen']) {
    it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
      providerId + ' keeps adaptive reasoning and channel-specific Fast for %s',
      (modelId) => {
        const result = planModelRequest({ model: effective(providerId, modelId), controls: { fastModel: true } });
        if (!result.ok) throw new Error(result.message);
        const body = wire(result.plan);
        expect(body).toMatchObject({
          model: modelId,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'medium' },
        });
        expect(body.speed).toBe(
          providerId === 'google-vertex-anthropic' && modelId === 'claude-opus-5-6' ? 'fast' : undefined,
        );
      },
    );
  }

  it.each(['google-ai-studio', 'google-vertex'])('exposes Helium thinking levels on %s', (id) => {
    const model = effective(id, 'gemini-helium');
    expect(model.controls.reasoning).toMatchObject({
      levels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      defaultSelection: 'high',
    });
    expect(model.contextTiers[0]).toMatchObject({ maxTotalTokens: 1048576, maxOutputTokens: 65536 });
  });

  it('binds Claude Opus 5.5 Fast to Anthropic API only', () => {
    const api = planModelRequest({ model: effective('anthropic', 'claude-opus-5-5'), controls: { fastModel: true } });
    expect(api.ok).toBe(true);
    if (!api.ok) throw new Error(api.message);
    expect(api.plan.fastMode).toBe(true);
    expect(api.plan.headers['anthropic-beta']).toContain('fast-mode-2026-02-01');
    expect(wire(api.plan)).toMatchObject({ speed: 'fast' });

    const account = planModelRequest({
      model: effective('claude-account', 'claude-opus-5-5'),
      controls: { fastModel: true },
    });
    expect(account.ok).toBe(true);
    if (!account.ok) throw new Error(account.message);
    expect(account.plan.fastMode).toBe(false);
    expect(wire(account.plan)).not.toHaveProperty('speed');
    expect(account.plan.headers['anthropic-beta']).not.toContain('fast-mode-2026-02-01');
    expect(account.plan.headers['anthropic-beta']).toContain('oauth-2025-04-20');
  });

  it('uses Claude Fable 5.2 adaptive thinking and GA Fast without the legacy beta header', () => {
    const result = planModelRequest({
      model: effective('anthropic', 'claude-fable-5-2'),
      controls: { fastModel: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(wire(result.plan)).toMatchObject({
      model: 'claude-fable-5-2',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      speed: 'fast',
    });
    expect(result.plan.headers['anthropic-beta'] ?? '').not.toContain('fast-mode-2026-02-01');
  });

  for (const surfaceId of ['glm-global-coding-plan']) {
    it(`${surfaceId} sends each exposed GLM effort and recommends executable identities`, () => {
      const surface = catalog.surfaces.get(surfaceId)!.surface;
      expect(surface.recommendedModels).toEqual(['glm-5.4', 'glm-5.3-flash']);
      for (const level of ['low', 'high', 'max'] as const) {
        const model = effective(surfaceId, 'glm-5.4');
        const result = planModelRequest({ model, controls: { reasoningLevel: level } });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.message);
        expect(wire(result.plan).output_config).toEqual({ effort: level });
      }
    });
  }

  it('fails closed for GLM CN while its context limit remains unverified', () => {
    const model = effective('glm-cn-coding-plan', 'glm-5.3-flash');
    expect(model.defaultBudgetTokens).toBe(0);
    expect(model.visionInput.state).toBe('supported');
    expect(planModelRequest({ model }).ok).toBe(false);
  });

  it.each(['minimax-cn', 'minimax-global', 'minimax-cn-coding-plan', 'minimax-global-coding-plan'])(
    '%s uses adaptive M4 reasoning on Messages and reasoning_effort on Chat Completions',
    (id) => {
      for (const protocol of ['AnthropicMessages', 'OpenAICompatibleChatCompletions'] as const) {
        const model = effective(id, 'MiniMax-M4', protocol);
        expect(model.controls.reasoning).toMatchObject({ supportsOff: false, defaultSelection: 'max' });
        const result = planModelRequest({ model, controls: { reasoningLevel: 'xhigh' } });
        if (!result.ok) throw new Error(result.message);
        const body = wire(result.plan);
        if (protocol === 'AnthropicMessages') {
          expect(body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } });
          expect(body).not.toHaveProperty('reasoning_effort');
        } else {
          expect(body.reasoning_effort).toBe('xhigh');
          expect(body).not.toHaveProperty('thinking');
        }
      }
    },
  );

  for (const [surfaceId, modelId] of [
    ['minimax-cn', 'MiniMax-M3'],
    ['minimax-global', 'MiniMax-M3'],
  ] as const) {
    it(`${surfaceId} leaves unresolved ${modelId} reasoning to the provider on both routes`, () => {
      for (const protocol of ['AnthropicMessages', 'OpenAICompatibleChatCompletions'] as const) {
        const result = planModelRequest({ model: effective(surfaceId, modelId, protocol) });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.message);
        expect(result.plan.reasoningWire.selection).toBe('unknown');
        const body = wire(result.plan);
        for (const key of ['thinking', 'reasoning', 'reasoning_effort', 'output_config']) {
          expect(body).not.toHaveProperty(key);
        }
      }
    });
  }
});
