import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { lookupMock, requestPinnedMock } = vi.hoisted(() => ({ lookupMock: vi.fn(), requestPinnedMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));
vi.mock('../../../../runtime/net/pinnedTransport', () => ({ requestPinned: requestPinnedMock }));

import { webSearchService } from '@shared/web-search/searchServiceCatalog';
import { parseExaText, parseParallelText, searchWithService } from './searchServiceAdapters';
import type { WebSearchCall } from './searchTypes';

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8');
const mcpText = (reply: string) =>
  (JSON.parse(reply) as { result: { content: Array<{ text: string }> } }).result.content[0].text;
const exaText = () =>
  mcpText(
    fixture('exa-relaxed-precision.sse')
      .split('\n')
      .find((line) => line.startsWith('data:'))!
      .slice(5),
  );

const call = (key: string | null = null): WebSearchCall => ({ query: 'RenderDoc', limit: 6, key, answers: () => true });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const lastRequest = () => {
  const [pinned, init] = requestPinnedMock.mock.calls.at(-1) as [
    { href: string },
    { method: string; headers: Record<string, string>; body: string | null },
  ];
  return { url: new URL(pinned.href), ...init };
};

describe('search service adapters', () => {
  beforeEach(() => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    requestPinnedMock.mockReset();
  });

  it('reports a service with no response body as unavailable', async () => {
    requestPinnedMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(searchWithService(webSearchService('tavily'), call('fixture'))).resolves.toMatchObject({
      ok: false,
      failure: 'unavailable',
      detail: 'HTTP 204',
    });
  });
  it('splits Exa text into results even when a highlight contains a rule', () => {
    const results = parseExaText(exaText());

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      title: 'Issue with RelaxedPrecision(half) on Vulkan',
      url: 'https://github.com/Unity-Technologies/HLSLcc/issues/57',
      source: 'github.com',
    });
    expect(results[1].url).toBe('https://github.com/godotengine/godot/pull/69521');
  });

  it('parses Parallel results with their excerpts', () => {
    const results = parseParallelText(mcpText(fixture('parallel-relaxed-precision.json')));

    expect(results).toHaveLength(2);
    expect(results?.[0].url.startsWith('https://chromium.googlesource.com/angle/')).toBe(true);
    expect(results?.[0].snippet).toContain('RelaxedPrecision');
  });

  it('sends Tavily a bearer key and JSON body, and classifies its refusals', async () => {
    requestPinnedMock.mockResolvedValueOnce(
      json({ results: [{ title: 'RenderDoc', url: 'https://renderdoc.org/', content: 'Debugger' }] }),
    );
    const ok = await searchWithService(webSearchService('tavily'), call('tvly-secret'));

    expect(ok).toMatchObject({ ok: true, results: [{ title: 'RenderDoc', url: 'https://renderdoc.org/' }] });
    const request = lastRequest();
    expect(request.method).toBe('POST');
    expect(request.headers.authorization).toBe('Bearer tvly-secret');
    expect(JSON.parse(request.body ?? '')).toMatchObject({ query: 'RenderDoc' });

    for (const [status, failure] of [
      [401, 'key_invalid'],
      [432, 'quota_exhausted'],
      [429, 'rate_limited'],
    ] as const) {
      requestPinnedMock.mockResolvedValueOnce(new Response('', { status }));
      expect(await searchWithService(webSearchService('tavily'), call('tvly-secret'))).toMatchObject({
        ok: false,
        failure,
      });
    }
  });

  it('queries Brave with its token header and strips markup from descriptions', async () => {
    requestPinnedMock.mockResolvedValueOnce(
      json({
        web: {
          results: [
            { title: 'RenderDoc', url: 'https://renderdoc.org/', description: 'A <strong>graphics</strong> debugger' },
          ],
        },
      }),
    );

    const outcome = await searchWithService(webSearchService('brave'), call('brave-secret'));

    const request = lastRequest();
    expect(request.method).toBe('GET');
    expect(request.headers['x-subscription-token']).toBe('brave-secret');
    expect(request.url.searchParams.get('q')).toBe('RenderDoc');
    expect(request.url.searchParams.get('count')).toBe('6');
    expect(outcome).toMatchObject({ ok: true, results: [{ snippet: 'A graphics debugger' }] });
  });

  it('reads a tool error reported in an MCP reply as a rate limit', async () => {
    requestPinnedMock.mockResolvedValueOnce(
      json({ result: { isError: true, content: [{ type: 'text', text: 'Rate limit reached, retry later' }] } }),
    );

    expect(await searchWithService(webSearchService('parallel'), call())).toMatchObject({
      ok: false,
      failure: 'rate_limited',
    });
  });
});
