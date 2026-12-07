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
  const body: Record<string, unknown> = { model: plan.effectiveModelId, top_p: 0.97, temperature: 0.6 };
  applyAnthropicReasoning(body, plan.reasoningWire, null);
  applyOpenAiCompatibleReasoning(body, plan.reasoningWire);
  Object.assign(body, buildOpenAiResponsesReasoning(plan.reasoningWire, null));
  return applyRequestPlanBody(body, plan);
}

describe('reviewed provider catalog request paths', () => {
  for (const modelId of ['deepseek-flash']) {
    for (const protocol of ['OpenAIResponses', 'OpenAICompatibleChatCompletions', 'AnthropicMessages'] as const) {
      it(`${modelId} preserves sampling and maps on/off through ${protocol}`, () => {
        const model = effective('deepseek', modelId, protocol);
        for (const level of ['off', 'low', 'high', 'max'] as const) {
          const result = planModelRequest({ model, controls: { reasoningLevel: level } });
          expect(result.ok).toBe(true);
          if (!result.ok) throw new Error(result.message);
          const body = wire(result.plan);
          expect(body.top_p).toBe(0.97);
          if (level !== 'off') expect(body).not.toHaveProperty('temperature');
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
      expect(wire(result.plan)).not.toHaveProperty('temperature');
      expect(wire(result.plan)).not.toHaveProperty('service_tier');
    }
    const fast = planModelRequest({ model, controls: { reasoningLevel: 'low', fastModel: true } });
    expect(fast.ok).toBe(true);
    if (!fast.ok) throw new Error(fast.message);
    expect(wire(fast.plan).service_tier).toBe('priority');
  });

  it.each(['openai', 'openai-us', 'openai-eu'])('uses GPT-6.2 Responses with Fast on %s', (surfaceId) => {
    const model = effective(surfaceId, 'gpt-6.2-astra');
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
      model: 'gpt-6.2-astra',
      reasoning: { effort: 'xhigh' },
      service_tier: 'fast',
    });
    expect(wire(result.plan)).not.toHaveProperty('temperature');
    expect(wire(result.plan)).not.toHaveProperty('top_p');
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
    expect(wire(result.plan)).not.toHaveProperty('temperature');
    expect(wire(result.plan)).not.toHaveProperty('top_p');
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

  for (const [surfaceId, modelId] of [
    ['minimax-cn', 'MiniMax-M3'],
    ['minimax-global', 'MiniMax-M3'],
    ['minimax-cn-coding-plan', 'MiniMax-M4'],
    ['minimax-global-coding-plan', 'MiniMax-M4'],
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
