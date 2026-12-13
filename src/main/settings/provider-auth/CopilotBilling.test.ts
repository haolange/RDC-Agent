import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  parseCopilotBillingContribution,
  parseCopilotBillingTiers,
  parseCopilotModelCatalog,
  type CopilotCatalogMember,
} from './CopilotBilling';

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures', 'copilot-models.json'), 'utf8'),
) as unknown;

const members = (...modelIds: string[]): CopilotCatalogMember[] =>
  modelIds.map((modelId) => ({ modelId, aliases: [], label: modelId }));

const fixtureMembers: CopilotCatalogMember[] = [
  { modelId: 'gpt-6.2-sol', aliases: [], label: 'GPT-6.2 Sol' },
  { modelId: 'gpt-6-luna', aliases: [], label: 'GPT-6 Luna' },
  { modelId: 'claude-opus-5.5', aliases: [], label: 'Claude Opus 5.5' },
  { modelId: 'claude-sonnet-5', aliases: [], label: 'Claude Sonnet 5' },
];

describe('Copilot account catalog parser', () => {
  it('overlays account facts only onto manifest models, under their manifest ids and labels', () => {
    const catalog = parseCopilotModelCatalog(fixture, fixtureMembers);
    expect(catalog.models.map((model) => [model.id, model.label])).toEqual([
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6-luna', 'GPT-6 Luna'],
      ['claude-opus-5.5', 'Claude Opus 5.5'],
      ['claude-sonnet-5', 'Claude Sonnet 5'],
    ]);
    expect(catalog.contributions.map((model) => model.modelId)).toEqual([
      'gpt-6.2-sol',
      'gpt-6-luna',
      'claude-opus-5.5',
      'claude-sonnet-5',
    ]);
    for (const contribution of catalog.contributions) expect(contribution).not.toHaveProperty('label');
    expect(catalog.models.find((model) => model.id === 'claude-sonnet-5')).toMatchObject({
      availability: 'unavailable',
      availabilityReason: expect.stringContaining('current Copilot account'),
    });

    const gpt = catalog.contributions.find((model) => model.modelId === 'gpt-6.2-sol');
    expect(gpt).toMatchObject({
      availability: 'available',
      routeOptions: [
        expect.objectContaining({
          id: 'OpenAICompatibleChatCompletions',
          route: expect.objectContaining({ baseUrl: 'https://api.githubcopilot.com' }),
        }),
        expect.objectContaining({
          id: 'OpenAIResponses',
          route: expect.objectContaining({ baseUrl: 'https://api.githubcopilot.com' }),
        }),
      ],
      controls: {
        reasoning: {
          kind: 'levels',
          supportsOff: true,
          levels: ['low', 'medium', 'high', 'xhigh'],
          defaultState: 'known',
          defaultSelection: 'high',
        },
      },
      toolCalling: { state: 'supported' },
      visionInput: { state: 'supported' },
      structuredOutput: { state: 'supported' },
    });
    expect(gpt).not.toHaveProperty('executionBindings');
    expect(gpt).not.toHaveProperty('contextTiers');
  });

  it('parses account-specific default and long-context billing rows', () => {
    const catalog = parseCopilotModelCatalog(fixture, fixtureMembers);
    expect(parseCopilotBillingTiers(catalog.billingByModel['gpt-6.2-sol'])).toEqual([
      {
        id: 'default',
        label: 'Default',
        maxPromptTokens: 272_000,
        maxOutputTokens: 128_000,
        maxTotalTokens: 400_000,
        activation: { kind: 'implicit' },
        entitlement: 'granted',
      },
      {
        id: 'long_context',
        label: 'Long context',
        maxPromptTokens: 922_000,
        maxOutputTokens: 128_000,
        maxTotalTokens: 1_050_000,
        activation: { kind: 'implicit' },
        entitlement: 'unknown',
      },
    ]);
    expect(parseCopilotBillingTiers(catalog.billingByModel['gpt-6-luna'])).toEqual([
      {
        id: 'default',
        label: 'Default',
        maxPromptTokens: 272_000,
        maxOutputTokens: 64_000,
        maxTotalTokens: 336_000,
        activation: { kind: 'implicit' },
        entitlement: 'unknown',
      },
    ]);
    expect(parseCopilotBillingContribution('gpt-6.2-sol', catalog.billingByModel['gpt-6.2-sol'])).toMatchObject({
      controls: {
        maxContext: { state: 'selectable', tierId: 'long_context', entitlement: 'unknown' },
      },
      executionBindings: [
        {
          id: 'context:copilot-long-context',
          when: { maxContext: true },
          actions: [{ kind: 'client-tier', tierId: 'long_context' }],
          entitlement: 'unknown',
        },
      ],
    });
    expect(parseCopilotBillingContribution('gpt-6-luna', catalog.billingByModel['gpt-6-luna'])).toMatchObject({
      controls: { maxContext: { state: 'unsupported', fixedValue: false } },
    });
  });

  it('parses a Gemini Flash billing threshold without declaring structural controls', () => {
    const catalog = parseCopilotModelCatalog(
      {
        data: [
          {
            id: 'gemini-3.8-flash',
            name: 'Gemini 3.8 Flash',
            model_picker_enabled: true,
            supported_endpoints: ['/chat/completions'],
            capabilities: {
              type: 'chat',
              limits: {
                max_prompt_tokens: 200_000,
                max_output_tokens: 64_000,
                max_context_window_tokens: 264_000,
              },
            },
            billing: {
              token_prices: {
                default: { context_max: 200_000, entitlement: 'granted' },
              },
            },
          },
        ],
      },
      members('gemini-3.8-flash'),
    );

    expect(parseCopilotBillingTiers(catalog.billingByModel['gemini-3.8-flash'])).toEqual([
      {
        id: 'default',
        label: 'Default',
        maxPromptTokens: 200_000,
        maxOutputTokens: 64_000,
        maxTotalTokens: 264_000,
        activation: { kind: 'implicit' },
        entitlement: 'granted',
      },
    ]);
    expect(catalog.contributions[0]).not.toHaveProperty('controls');
  });

  it('lets an account policy denial dominate incomplete billing metadata', () => {
    expect(
      parseCopilotBillingTiers({
        limits: { maxPromptTokens: 272_000, maxTotalTokens: 1_000_000 },
        tokenPrices: { default: { context_max: 272_000 } },
        entitlement: 'denied',
      }),
    ).toEqual([expect.objectContaining({ entitlement: 'denied' })]);
  });

  it('does not infer fixed 1M or Fast from Copilot model names', () => {
    const modelIds = ['claude-sonnet-5', 'claude-opus-4.8-fast', 'unverified-model'];
    const catalog = parseCopilotModelCatalog(
      {
        data: modelIds.map((id) => ({
          id,
          model_picker_enabled: true,
          supported_endpoints: ['/chat/completions'],
          capabilities: { type: 'chat', supports: {} },
        })),
      },
      members(...modelIds),
    );
    expect(catalog.contributions).toHaveLength(modelIds.length);
    for (const contribution of catalog.contributions) {
      expect(contribution).not.toHaveProperty('controls');
      expect(contribution).not.toHaveProperty('executionBindings');
      expect(contribution).not.toHaveProperty('contextTiers');
    }
  });

  it('selects the only account-advertised route instead of retaining an unsupported provider default', () => {
    const catalog = parseCopilotModelCatalog(
      {
        data: [
          {
            id: 'responses-only-model',
            model_picker_enabled: true,
            supported_endpoints: ['/responses'],
            capabilities: { type: 'chat', supports: {}, limits: { max_context_window_tokens: 128_000 } },
          },
        ],
      },
      members('responses-only-model'),
    );

    expect(catalog.contributions).toEqual([
      expect.objectContaining({
        modelId: 'responses-only-model',
        preferredRouteOptionId: 'OpenAIResponses',
        routeOptions: [expect.objectContaining({ id: 'OpenAIResponses' })],
      }),
    ]);
  });

  it('admits a manifest model only from an account row with an advertised agent endpoint', () => {
    const catalog = parseCopilotModelCatalog(
      {
        data: [
          {
            id: 'claude-opus-5.5',
            name: 'Claude Opus 5.5',
            model_picker_enabled: true,
            supported_endpoints: ['/v1/messages'],
            capabilities: { type: 'chat' },
          },
          {
            id: 'claude-sonnet-5.5',
            name: 'Claude Sonnet 5.5',
            model_picker_enabled: true,
            capabilities: { type: 'chat' },
          },
        ],
      },
      members('claude-opus-5.5', 'claude-sonnet-5.5'),
    );

    expect(catalog.models.map((model) => model.id)).toEqual(['claude-opus-5.5']);
    expect(catalog.contributions).toEqual([
      expect.objectContaining({
        modelId: 'claude-opus-5.5',
        preferredRouteOptionId: 'AnthropicMessages',
        routeOptions: [expect.objectContaining({ id: 'AnthropicMessages' })],
      }),
    ]);
  });

  it('parses supported_reasoning_efforts for /v1/messages Copilot models into Anthropic controls', () => {
    const catalog = parseCopilotModelCatalog(
      {
        data: [
          {
            id: 'claude-sonnet-5.5',
            name: 'Claude Sonnet 5.5',
            model_picker_enabled: true,
            supported_endpoints: ['/v1/messages', '/chat/completions'],
            supported_reasoning_efforts: ['low', 'medium', 'high', 'max'],
            default_reasoning_effort: 'high',
            capabilities: { type: 'chat', supports: { tool_calls: true, vision: true } },
          },
        ],
      },
      members('claude-sonnet-5.5'),
    );

    expect(catalog.contributions).toEqual([
      expect.objectContaining({
        modelId: 'claude-sonnet-5.5',
        preferredRouteOptionId: 'AnthropicMessages',
        controls: {
          reasoning: expect.objectContaining({
            kind: 'levels',
            levels: ['low', 'medium', 'high', 'max'],
            defaultState: 'known',
            defaultSelection: 'high',
            wireProfile: expect.objectContaining({
              kind: 'anthropic',
              on: 'high',
              onMode: 'adaptive',
            }),
          }),
        },
      }),
    ]);
  });

  it('keeps live Copilot effort levels selectable when the default is missing or is not a supported level', () => {
    const catalog = parseCopilotModelCatalog(
      {
        data: [
          {
            id: 'gpt-6-luna',
            name: 'GPT-6 Luna',
            model_picker_enabled: true,
            supported_endpoints: ['/responses', 'ws:/responses'],
            capabilities: {
              type: 'chat',
              supports: {
                reasoning_effort: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                tool_calls: true,
                vision: true,
                structured_outputs: true,
              },
              limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 272_000, max_output_tokens: 128_000 },
            },
          },
          {
            id: 'gemini-4-hydrogen',
            name: 'Gemini 4 Hydrogen',
            model_picker_enabled: true,
            supported_endpoints: ['/chat/completions'],
            default_reasoning_effort: 'max',
            capabilities: {
              type: 'chat',
              supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], tool_calls: true },
              limits: { max_context_window_tokens: 1_048_576, max_prompt_tokens: 983_040, max_output_tokens: 65_536 },
            },
          },
        ],
      },
      members('gpt-6-luna', 'gemini-4-hydrogen'),
    );

    const luna = catalog.contributions.find((m) => m.modelId === 'gpt-6-luna');
    expect(luna?.controls?.reasoning).toMatchObject({
      kind: 'levels',
      supportsOff: true,
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultState: 'unknown',
      defaultSelection: 'low',
    });
    const hydrogen = catalog.contributions.find((m) => m.modelId === 'gemini-4-hydrogen');
    expect(hydrogen?.controls?.reasoning).toMatchObject({
      kind: 'levels',
      supportsOff: false,
      levels: ['low', 'medium', 'high', 'xhigh'],
      defaultState: 'unknown',
      defaultSelection: 'low',
    });
    expect(
      parseCopilotBillingContribution('gemini-4-hydrogen', catalog.billingByModel['gemini-4-hydrogen']),
    ).toMatchObject({
      controls: { maxContext: { state: 'fixed', fixedValue: true, entitlement: 'granted' } },
    });
  });
});
