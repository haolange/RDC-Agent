import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    decryptString: () => '',
    encryptString: (value: string) => Buffer.from(value),
  },
}));

import { loadProviderSurface } from '../../provider-catalog/ProviderCatalogRegistry';
import { providerAccountAuthService } from '../../settings/provider-auth/ProviderAccountAuthService';
import { providerRuntimeCredentialService } from '../../settings/provider-auth/ProviderRuntimeCredentialService';
import { createTestRequestPlan } from '../../testing/createTestRequestPlan';
import { encodeAgentModel, configuredRuntimeProvider } from './ConfiguredRuntimeProvider';
import type { FrozenProviderRuntimeCredential } from '../../settings/provider-auth/ProviderRuntimeCredentialService';

const ANTHROPIC_SSE = [
  'data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":1,"output_tokens":0}}}',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}',
  'data: {"type":"content_block_stop","index":0}',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
  'data: {"type":"message_stop"}',
  '',
].join('\n\n');

const requestPlan = createTestRequestPlan({
  providerId: 'openai',
  adapterId: 'openai-responses',
  catalogRevision: 'test-catalog',
  routeRevision: 'test-route',
  selectedModelId: 'gpt-5.4',
  effectiveModelId: 'gpt-5.4',
  appliedBindingIds: [],
  route: { protocol: 'OpenAIResponses', baseUrl: 'https://api.openai.com/v1', source: 'catalog' },
  headers: {},
  bodyPatch: {},
  contextBudgetTokens: 128_000,
  contextMode: 'normal',
  contextWindowTokens: 128_000,
  activeTierId: 'normal',
  fastMode: false,
  reasoningWire: {
    selection: 'off',
    control: {
      kind: 'none',
      supportsOff: true,
      levels: [],
      defaultSelection: 'off',
      wireProfile: { kind: 'none' },
    },
  },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ConfiguredRuntimeProvider credential operation', () => {
  it('fails closed when an Azure route lacks its API key', async () => {
    vi.spyOn(providerRuntimeCredentialService, 'get').mockReturnValue({
      handle: 'azure-lease',
      providerId: 'azure',
      operation: 'chat',
      createdAt: 0,
      provider: {
        id: 'azure',
        label: 'Azure',
        protocol: 'AzureOpenAIChatCompletions',
        authMode: 'api-key',
        enabled: true,
        apiKey: '',
      },
      connectionValues: {},
      connectionHeaders: {},
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const azurePlan = createTestRequestPlan({
      ...requestPlan,
      providerId: 'azure',
      adapterId: 'azure-openai-chat',
      selectedModelId: 'azure-model',
      effectiveModelId: 'azure-model',
      route: { protocol: 'AzureOpenAIChatCompletions', baseUrl: 'https://example.test/v1', source: 'catalog' },
    });
    await expect(
      configuredRuntimeProvider
        .stream(
          encodeAgentModel('azure', 'azure-model', { contextWindow: 128_000, maxOutputTokens: 4096 }),
          { messages: [], systemPrompt: '' },
          { requestPlan: azurePlan, credentialHandle: 'azure-lease' },
        )
        .result(),
    ).rejects.toThrow(/missing apiKey/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      'openai-compatible',
      'OpenAICompatibleChatCompletions',
      [
        { choices: [{ index: 0, delta: { content: 'Local response' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ],
    ],
    [
      'openai-responses',
      'OpenAIResponses',
      [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Local response' },
        { type: 'response.completed', response: { id: 'r1', status: 'completed' } },
      ],
    ],
  ] as const)('allows a configured local runtime without a key for %s', async (adapterId, protocol, events) => {
    vi.spyOn(providerRuntimeCredentialService, 'get').mockReturnValue({
      handle: 'local-lease',
      providerId: 'lm-studio',
      operation: 'chat',
      createdAt: 0,
      provider: { id: 'lm-studio', label: 'LM Studio', protocol, authMode: 'local', enabled: true, apiKey: '' },
      connectionValues: {},
      connectionHeaders: {},
    });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', fetch);
    const localPlan = createTestRequestPlan({
      ...requestPlan,
      providerId: 'lm-studio',
      adapterId,
      selectedModelId: 'local-model',
      effectiveModelId: 'local-model',
      route: { protocol, baseUrl: 'http://127.0.0.1:1234/v1', source: 'catalog' },
    });
    const message = await configuredRuntimeProvider
      .stream(
        encodeAgentModel('lm-studio', 'local-model', { contextWindow: 128_000, maxOutputTokens: 4096 }),
        { messages: [], systemPrompt: '' },
        { requestPlan: localPlan, credentialHandle: 'local-lease' },
      )
      .result();
    expect(message.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'Local response' }));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('requires a chat lease and rejects an embed lease', async () => {
    const get = vi
      .spyOn(providerRuntimeCredentialService, 'get')
      .mockImplementation((_handle, _providerId, expectedOperation) => {
        if (expectedOperation !== 'chat') {
          throw new Error(`Runtime credential handle is not issued for ${expectedOperation}.`);
        }
        throw new Error('Runtime credential handle is not issued for chat.');
      });

    const stream = configuredRuntimeProvider.stream(
      encodeAgentModel('openai', 'gpt-5.4', { contextWindow: 128_000, maxOutputTokens: 4096 }),
      { messages: [], systemPrompt: '' },
      {
        requestPlan,
        credentialHandle: 'embed-lease',
      },
    );

    await expect(stream.result()).rejects.toThrow('not issued for chat');
    expect(get).toHaveBeenCalledWith('embed-lease', 'openai', 'chat');
  });

  it.each(['model', 'user'] as const)(
    'honors the credential endpoint on retry for a %s route when allowed',
    async (source) => {
      await loadProviderSurface('github-copilot');
      const firstEndpoint = 'https://copilot-initial.example';
      const refreshedEndpoint = 'https://copilot-refreshed.example';
      const lease: FrozenProviderRuntimeCredential = {
        handle: 'copilot-lease',
        providerId: 'github-copilot',
        operation: 'chat',
        createdAt: 0,
        provider: {
          id: 'github-copilot',
          label: 'GitHub Copilot',
          protocol: 'AnthropicMessages',
          authMode: 'account',
          enabled: true,
          apiKey: 'copilot-initial-token',
          baseUrl: firstEndpoint,
        },
        connectionValues: {},
        connectionHeaders: {},
      };
      vi.spyOn(providerRuntimeCredentialService, 'get').mockImplementation(() => lease);
      vi.spyOn(providerAccountAuthService, 'forceRefreshRuntimeCredentials').mockResolvedValue();
      const refresh = vi.spyOn(providerRuntimeCredentialService, 'refresh').mockImplementation(() => {
        lease.provider = { ...lease.provider, apiKey: 'copilot-refreshed-token', baseUrl: `${refreshedEndpoint}/` };
        return Promise.resolve();
      });

      const fetch = vi
        .fn<(url: string, init: RequestInit) => Promise<Response>>()
        .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
        .mockResolvedValueOnce(new Response(ANTHROPIC_SSE, { headers: { 'Content-Type': 'text/event-stream' } }));
      vi.stubGlobal('fetch', fetch);
      const plan = createTestRequestPlan({
        ...requestPlan,
        providerId: 'github-copilot',
        adapterId: 'anthropic-messages',
        selectedModelId: 'claude-haiku-5.5',
        effectiveModelId: 'claude-haiku-5.5',
        route: { protocol: 'AnthropicMessages', baseUrl: `${firstEndpoint}/v1`, source },
      });

      const message = await configuredRuntimeProvider
        .stream(
          encodeAgentModel('github-copilot', plan.selectedModelId, { contextWindow: 128_000, maxOutputTokens: 4096 }),
          { messages: [], systemPrompt: '' },
          { requestPlan: plan, credentialHandle: lease.handle },
        )
        .result();

      expect(message.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'OK' }));
      expect(refresh).toHaveBeenCalledExactlyOnceWith(lease.handle, lease.providerId);
      const retryEndpoint = source === 'model' ? refreshedEndpoint : firstEndpoint;
      expect(fetch.mock.calls.map(([url, init]) => [url, new Headers(init.headers).get('Authorization')])).toEqual([
        [`${firstEndpoint}/v1/messages`, 'Bearer copilot-initial-token'],
        [`${retryEndpoint}/v1/messages`, 'Bearer copilot-refreshed-token'],
      ]);
    },
  );

  it('sends Bearer authorization instead of x-api-key for github-copilot AnthropicMessages and keeps x-api-key for anthropic', async () => {
    vi.spyOn(providerRuntimeCredentialService, 'get').mockReturnValue({
      handle: 'copilot-lease',
      providerId: 'github-copilot',
      operation: 'chat',
      createdAt: 0,
      provider: {
        id: 'github-copilot',
        label: 'GitHub Copilot',
        protocol: 'AnthropicMessages',
        authMode: 'account',
        enabled: true,
        apiKey: 'copilot-bearer-token',
      },
      connectionValues: {},
      connectionHeaders: {},
    });
    const capturedHeaders: Headers[] = [];
    const capturedBodies: Array<{ tools?: Array<{ name: string; input_schema: Record<string, unknown> }> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        capturedHeaders.push(new Headers(init.headers));
        capturedBodies.push(
          JSON.parse(String(init.body)) as { tools?: Array<{ name: string; input_schema: Record<string, unknown> }> },
        );
        return new Response(ANTHROPIC_SSE, { headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );

    const copilotPlan = createTestRequestPlan({
      ...requestPlan,
      providerId: 'github-copilot',
      adapterId: 'anthropic-messages',
      selectedModelId: 'claude-haiku-5.5',
      effectiveModelId: 'claude-haiku-5.5',
      route: { protocol: 'AnthropicMessages', baseUrl: 'https://api.githubcopilot.com/v1', source: 'catalog' },
    });
    const copilotMsg = await configuredRuntimeProvider
      .stream(
        encodeAgentModel('github-copilot', 'claude-haiku-5.5', { contextWindow: 128_000, maxOutputTokens: 4096 }),
        {
          messages: [],
          systemPrompt: '',
          tools: [
            {
              name: 'rdc_probe',
              description: 'probe',
              parameters: {
                type: 'object',
                required: ['action'],
                oneOf: [{ type: 'object', required: ['action'], properties: { action: { const: 'probe' } } }],
                properties: {
                  action: { type: 'string' },
                  args: {
                    type: 'object',
                    oneOf: [{ type: 'object', properties: { action: { const: 'event_list' } } }],
                  },
                },
              },
            },
          ],
        },
        { requestPlan: copilotPlan, credentialHandle: 'copilot-lease' },
      )
      .result();
    expect(copilotMsg.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'OK' }));
    expect(capturedHeaders[0].get('Authorization')).toBe('Bearer copilot-bearer-token');
    expect(capturedHeaders[0].get('anthropic-version')).toBeTruthy();
    expect(capturedHeaders[0].has('x-api-key')).toBe(false);
    const wireSchema = capturedBodies[0].tools?.[0]?.input_schema;
    expect(wireSchema).not.toHaveProperty('oneOf');
    expect(wireSchema).not.toHaveProperty('allOf');
    expect(wireSchema).not.toHaveProperty('anyOf');
    expect((wireSchema?.properties as Record<string, unknown>)?.args).toHaveProperty('oneOf');

    vi.spyOn(providerRuntimeCredentialService, 'get').mockReturnValue({
      handle: 'anthropic-lease',
      providerId: 'anthropic',
      operation: 'chat',
      createdAt: 0,
      provider: {
        id: 'anthropic',
        label: 'Anthropic',
        protocol: 'AnthropicMessages',
        authMode: 'api-key',
        enabled: true,
        apiKey: 'sk-ant-key',
      },
      connectionValues: {},
      connectionHeaders: {},
    });
    const anthropicPlan = createTestRequestPlan({
      ...requestPlan,
      providerId: 'anthropic',
      adapterId: 'anthropic-messages',
      selectedModelId: 'claude-sonnet-5',
      effectiveModelId: 'claude-sonnet-5',
      route: { protocol: 'AnthropicMessages', baseUrl: 'https://api.anthropic.com/v1', source: 'catalog' },
    });
    await configuredRuntimeProvider
      .stream(
        encodeAgentModel('anthropic', 'claude-sonnet-5', { contextWindow: 128_000, maxOutputTokens: 4096 }),
        { messages: [], systemPrompt: '' },
        { requestPlan: anthropicPlan, credentialHandle: 'anthropic-lease' },
      )
      .result();
    expect(capturedHeaders[1].get('x-api-key')).toBe('sk-ant-key');
    expect(capturedHeaders[1].has('Authorization')).toBe(false);
  });
});
