import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { lookupMock, requestPinnedMock, settingsSnapshotMock, getSecretMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  requestPinnedMock: vi.fn(),
  settingsSnapshotMock: vi.fn(),
  getSecretMock: vi.fn(),
}));

vi.mock('dns/promises', () => ({
  lookup: lookupMock,
}));

vi.mock('../../../runtime/net/pinnedTransport', () => ({ requestPinned: requestPinnedMock }));
vi.mock('../../../settings/settings-core/SettingsService', () => ({
  settingsService: { snapshot: settingsSnapshotMock },
}));
vi.mock('../../../settings/settings-core/SecretStorageService', () => ({
  secretStorageService: { getSecret: getSecretMock },
}));

import { webFetchTool, webSearchTool } from './WebTools';
import { clearSearchPassOver } from './webSearch/searchChain';

function responseWithUrl(body: string, url: string, init?: ResponseInit): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, 'url', { value: url, configurable: true });
  return response;
}

describe('WebTools', () => {
  beforeEach(() => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    requestPinnedMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([204, 205, 304, 403, 200])(
    'rejects an empty HTTP %i instead of sending an empty source block',
    async (status) => {
      requestPinnedMock.mockResolvedValueOnce(new Response(null, { status }));
      await expect(webFetchTool.execute('empty', { url: 'https://example.com' })).rejects.toMatchObject({
        code: 'WEB_SOURCE_EMPTY',
      });
    },
  );

  it('fetches public HTTP text and returns structured details', async () => {
    requestPinnedMock.mockResolvedValue(
      responseWithUrl('Example Domain', 'https://example.com/', { status: 200, statusText: 'OK' }),
    );

    const result = await webFetchTool.execute('fetch-1', { url: 'https://example.com' });

    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(result.content[0].type === 'text' ? result.content[0].text : '').toContain('Status: 200 OK');
    expect(result.details).toMatchObject({
      kind: 'fetch',
      url: 'https://example.com/',
      status: 200,
      statusText: 'OK',
      truncated: false,
    });
    expect(requestPinnedMock).toHaveBeenCalled();
  });

  it('blocks localhost and private network targets before fetch', async () => {
    await expect(webFetchTool.execute('fetch-local', { url: 'http://localhost:3000' })).rejects.toThrow(
      'Blocked local host',
    );

    lookupMock.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(webFetchTool.execute('fetch-private', { url: 'https://example.internal' })).rejects.toThrow(
      'Blocked private network address',
    );
    expect(requestPinnedMock).not.toHaveBeenCalled();
  });

  it('blocks redirect hops that land on private addresses', async () => {
    requestPinnedMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'http://127.0.0.1/secret' },
      }),
    );

    await expect(webFetchTool.execute('fetch-redirect', { url: 'https://example.com/start' })).rejects.toThrow(
      /Blocked local host|Blocked private network/i,
    );
  });

  it('fails closed when DNS lookup fails', async () => {
    lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(webFetchTool.execute('fetch-dns', { url: 'https://missing.example' })).rejects.toThrow(
      /DNS lookup failed/i,
    );
    expect(requestPinnedMock).not.toHaveBeenCalled();
  });

  it('reports network failures with host and low-level cause', async () => {
    const cause = Object.assign(new Error('Client network socket disconnected'), { code: 'ECONNRESET' });
    requestPinnedMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }));

    await expect(webFetchTool.execute('fetch-reset', { url: 'https://example.com' })).rejects.toThrow(
      'Network request failed for example.com: ECONNRESET',
    );
  });

  describe('web_search', () => {
    const exaSse = readFileSync(new URL('./webSearch/__fixtures__/exa-relaxed-precision.sse', import.meta.url), 'utf8');
    const textOf = (result: Awaited<ReturnType<typeof webSearchTool.execute>>) =>
      result.content[0].type === 'text' ? result.content[0].text : '';

    beforeEach(() => {
      settingsSnapshotMock.mockReturnValue({ user: { tooling: {} } });
      getSecretMock.mockReturnValue('');
      for (const id of ['exa', 'parallel', 'web-page']) clearSearchPassOver(id);
    });

    it('answers from the first default service and sends an MCP tools/call', async () => {
      requestPinnedMock.mockResolvedValueOnce(
        new Response(exaSse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );

      const result = await webSearchTool.execute('search-1', {
        query: 'Adreno Vulkan RelaxedPrecision unpack UNorm4x8 OR half4 bug',
      });

      expect(textOf(result)).toContain('Service: Exa');
      expect(textOf(result)).toContain('https://github.com/Unity-Technologies/HLSLcc/issues/57');
      expect(result.details).toMatchObject({
        provider: 'Exa',
        attempts: [{ label: 'Exa', outcome: 'answered' }],
      });
      expect(requestPinnedMock).toHaveBeenCalledTimes(1);
      const init = requestPinnedMock.mock.calls[0][1] as { method: string; body: string };
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toMatchObject({ method: 'tools/call', params: { name: 'web_search_exa' } });
    });

    it('returns a successful empty search when every service answers with unrelated results', async () => {
      requestPinnedMock.mockImplementation((url: URL) => {
        if (url.hostname === 'search.parallel.ai') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        results: [{ url: 'https://dealer.example/cars', title: 'Used cars', excerpts: ['Sedans'] }],
                      }),
                    },
                  ],
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        if (url.hostname === 'mcp.exa.ai') {
          const text = 'Title: Used cars\nURL: https://dealer.example/cars\nPublished: N/A\nHighlights:\nSedans';
          return Promise.resolve(
            new Response(
              `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: 'text', text }] } })}\n`,
              {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              },
            ),
          );
        }
        return Promise.resolve(
          new Response('<li class="b_algo"><h2><a href="https://dealer.example/">Cars</a></h2><p>Sedans</p></li>', {
            status: 200,
          }),
        );
      });

      const result = await webSearchTool.execute('search-2', { query: 'GetMobileLocalLightData' });

      expect(textOf(result)).toContain('No relevant results');
      expect(result.details).toMatchObject({ resultCount: 0 });
    });

    it('fails with every service reason when no service could search', async () => {
      requestPinnedMock.mockRejectedValue(
        Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
      );

      const error = await webSearchTool.execute('search-3', { query: 'RenderDoc' }).catch((reason: unknown) => reason);

      expect(String(error)).toMatch(/PUBLIC_REQUEST_FAILED/);
      expect(String(error)).toMatch(/Exa: unavailable/);
      expect(String(error)).toMatch(/Parallel: unavailable/);
      expect(String(error)).toMatch(/Web page search: unavailable/);
    });
  });
});
