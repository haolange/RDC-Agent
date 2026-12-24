import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createProviderEntryFromCatalog, loadProviderSurface } from '../../provider-catalog/ProviderCatalogRegistry';
import { resolveProviderModels } from '../settings-core/settingsProviderSanitize';
import { discoverProviderModels } from './ProviderModelDiscovery';

vi.mock('electron', () => ({
  app: {
    getPath: () => process.env.TEMP ?? process.env.TMP ?? process.cwd(),
    getAppPath: () => process.cwd(),
  },
}));

describe('discoverProviderModels', () => {
  beforeAll(async () => {
    await loadProviderSurface('google-ai-studio');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['302ai', 'chutes'])(
    'keeps live rows through discovery and settings for %s without static models',
    async (id) => {
      const provider = createProviderEntryFromCatalog(id);
      const modelId = provider.recommendedModels[0]!;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({
            data: [
              {
                id: modelId,
                context_length: 65536,
                input_modalities: ['text', 'image'],
                output_modalities: ['text'],
                supported_features: ['tools'],
              },
            ],
          }),
        ),
      );
      const result = await discoverProviderModels(provider, 'test-key', provider.baseUrl!);
      expect(resolveProviderModels(id, result.models).map((model) => model.id)).toEqual([modelId]);
    },
  );

  it('uses the recommended order for new OpenAI connections', () => {
    expect(createProviderEntryFromCatalog('openai').recommendedModels.slice(0, 3)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6-luna',
    ]);
  });

  it('sends the Google AI Studio key in the header the runtime adapter uses, never in the URL', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ models: [{ name: 'models/gemini-4-hydrogen' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const provider = { ...createProviderEntryFromCatalog('google-ai-studio'), authMode: 'api-key' as const };

    await discoverProviderModels(provider, 'test-key', 'https://generativelanguage.googleapis.com/v1beta');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(init.headers).toEqual({ 'x-goog-api-key': 'test-key' });
  });
});
