import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { parseJsonValue } from '@shared/utils/jsonValue';
import { type WebSearchService } from '@shared/web-search/searchServiceCatalog';
import { requestPublicText, type PublicTextResponse } from '../publicText';
import {
  cleanHtmlText,
  extractPublishedDate,
  getSourceDomain,
  parseBingResults,
  parseDuckDuckGoResults,
} from './htmlSearchParsers';
import type { WebSearchCall, WebSearchFailure, WebSearchOutcome, WebSearchResult } from './searchTypes';

/**
 * One adapter per protocol in the search service catalog. Each turns a query into the shared result shape or into a
 * classified failure; a service response is checked once here, at the boundary, and trusted after.
 */
const SNIPPET_CHARS = 600;
const RESPONSE_BYTES = 512 * 1024;
/** Identifies this app's keyless calls to a service that rate-limits by session; not tied to any person. */
const ANONYMOUS_SESSION = randomBytes(16).toString('hex');

function snippet(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS)}…` : flat;
}

function result(title: string, url: string, body: string, published?: string | null): WebSearchResult {
  const date = published ? extractPublishedDate(published) : undefined;
  const source = getSourceDomain(url);
  return {
    title: title.trim() || url,
    url,
    snippet: snippet(body),
    ...(source ? { source } : {}),
    ...(date ? { publishedAt: date } : {}),
  };
}

function failed(failure: WebSearchFailure, detail: string): WebSearchOutcome {
  return { ok: false, failure, detail };
}

function classifyStatus(response: PublicTextResponse, quotaStatuses: readonly number[] = []): WebSearchOutcome {
  const detail = `HTTP ${response.status} ${response.statusText}`.trim();
  if (response.status === 429) return failed('rate_limited', detail);
  if (quotaStatuses.includes(response.status)) return failed('quota_exhausted', detail);
  if (response.status === 401 || response.status === 403) return failed('key_invalid', detail);
  return failed('unavailable', detail);
}

/** A failure a service reports in words (an MCP tool error) rather than in an HTTP status. */
function classifyText(text: string): WebSearchOutcome {
  const detail = snippet(text).slice(0, 200);
  if (/rate.?limit|too many requests|\b429\b/iu.test(text)) return failed('rate_limited', detail);
  if (/quota|credits?|usage limit|exceeded/iu.test(text)) return failed('quota_exhausted', detail);
  if (/api.?key|unauthori[sz]ed|forbidden|\b40[13]\b/iu.test(text)) return failed('key_invalid', detail);
  return failed('unavailable', detail);
}

/** A body that is not JSON parses to undefined, which every response schema then refuses. */
function json(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return parseJsonValue(text.trim());
  } catch {
    return undefined;
  }
}

const McpReplySchema = z.object({
  result: z
    .object({
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
      isError: z.boolean().optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** One stateless MCP `tools/call`; the reply is JSON or a server-sent event stream whose last data line is JSON. */
async function callMcpTool(
  endpoint: string,
  tool: string,
  args: Record<string, unknown>,
  headers: Record<string, string>,
  call: WebSearchCall,
): Promise<{ ok: true; text: string } | WebSearchOutcome> {
  const response = await requestPublicText(
    endpoint,
    call.signal,
    'application/json, text/event-stream',
    RESPONSE_BYTES,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    },
  );
  if (response.status !== 200) return classifyStatus(response);
  const payload = response.contentType.includes('text/event-stream')
    ? response.text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .at(-1)
        ?.slice(5)
    : response.text;
  const reply = McpReplySchema.safeParse(json(payload));
  if (!reply.success) return failed('unavailable', 'the service answered in an unexpected shape');
  if (reply.data.error) return classifyText(reply.data.error.message);
  const text = (reply.data.result?.content ?? []).map((part) => part.text ?? '').join('\n');
  return reply.data.result?.isError ? classifyText(text) : { ok: true, text };
}

/** Exa's MCP text: result blocks separated by `---`, each with `Title:`, `URL:`, `Published:` and `Highlights:`. */
export function parseExaText(text: string): WebSearchResult[] {
  // A highlight may itself hold a `---` rule, so only a rule followed by the next `Title:` separates results.
  return text.split(/\n-{3,}\n(?=\s*Title:)/u).flatMap((block) => {
    const field = (name: string) => block.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'mu'))?.[1]?.trim();
    const url = field('URL');
    if (!url || !/^https?:\/\//u.test(url)) return [];
    const highlights = block.split(/^Highlights:[ \t]*$/mu)[1] ?? '';
    const published = field('Published');
    return [result(field('Title') ?? url, url, highlights, published === 'N/A' ? null : published)];
  });
}

const ParallelResultsSchema = z.object({
  results: z.array(
    z.object({
      url: z.string(),
      title: z.string().nullish(),
      publish_date: z.string().nullish(),
      excerpts: z.array(z.string()).nullish(),
    }),
  ),
});

export function parseParallelText(text: string): WebSearchResult[] | null {
  const parsed = ParallelResultsSchema.safeParse(json(text));
  if (!parsed.success) return null;
  return parsed.data.results.map((item) =>
    result(item.title ?? item.url, item.url, (item.excerpts ?? []).join(' '), item.publish_date),
  );
}

async function searchExa(service: Extract<WebSearchService, { kind: 'exa' }>, call: WebSearchCall) {
  const reply = await callMcpTool(
    service.endpoint,
    'web_search_exa',
    { query: call.query, objective: `Pages that answer: ${call.query}`, numResults: call.limit },
    call.key ? { [service.authHeader]: call.key } : {},
    call,
  );
  if (!('text' in reply)) return reply;
  return { ok: true as const, results: parseExaText(reply.text), endpoint: service.endpoint };
}

async function searchParallel(service: Extract<WebSearchService, { kind: 'parallel' }>, call: WebSearchCall) {
  // Parallel takes short keyword queries without quotes or boolean operators.
  const keywords = call.query
    .replace(/"/gu, ' ')
    .replace(/\s+(?:OR|AND)\s+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const reply = await callMcpTool(
    service.endpoint,
    'web_search',
    { objective: call.query, search_queries: [keywords], session_id: ANONYMOUS_SESSION },
    {},
    call,
  );
  if (!('text' in reply)) return reply;
  const results = parseParallelText(reply.text);
  return results
    ? { ok: true as const, results, endpoint: service.endpoint }
    : failed('unavailable', 'the service answered in an unexpected shape');
}

const TavilyResultsSchema = z.object({
  results: z.array(
    z.object({ title: z.string(), url: z.string(), content: z.string(), published_date: z.string().nullish() }),
  ),
});

async function searchTavily(service: Extract<WebSearchService, { kind: 'tavily' }>, call: WebSearchCall) {
  const response = await requestPublicText(service.endpoint, call.signal, 'application/json', RESPONSE_BYTES, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [service.authHeader]: `${service.authScheme} ${call.key ?? ''}` },
    body: JSON.stringify({ query: call.query, max_results: call.limit, search_depth: 'basic' }),
  });
  if (response.status !== 200) return classifyStatus(response, service.quotaStatuses);
  const parsed = TavilyResultsSchema.safeParse(json(response.text));
  if (!parsed.success) return failed('unavailable', 'the service answered in an unexpected shape');
  return {
    ok: true as const,
    endpoint: service.endpoint,
    results: parsed.data.results.map((item) => result(item.title, item.url, item.content, item.published_date)),
  };
}

const BraveResultsSchema = z.object({
  web: z
    .object({
      results: z.array(
        z.object({
          title: z.string(),
          url: z.string(),
          description: z.string().nullish(),
          page_age: z.string().nullish(),
        }),
      ),
    })
    .optional(),
});

async function searchBrave(service: Extract<WebSearchService, { kind: 'brave' }>, call: WebSearchCall) {
  const url = `${service.endpoint}?${new URLSearchParams({ q: call.query, count: String(call.limit) }).toString()}`;
  const response = await requestPublicText(url, call.signal, 'application/json', RESPONSE_BYTES, {
    method: 'GET',
    headers: { [service.authHeader]: call.key ?? '' },
  });
  if (response.status !== 200) return classifyStatus(response, service.quotaStatuses);
  const parsed = BraveResultsSchema.safeParse(json(response.text));
  if (!parsed.success) return failed('unavailable', 'the service answered in an unexpected shape');
  return {
    ok: true as const,
    endpoint: service.endpoint,
    results: (parsed.data.web?.results ?? []).map((item) =>
      result(cleanHtmlText(item.title), item.url, cleanHtmlText(item.description ?? ''), item.page_age),
    ),
  };
}

/** DuckDuckGo's HTML page first; Bing's when DuckDuckGo fails or does not answer the query. */
async function searchWebPages(service: Extract<WebSearchService, { kind: 'web-page' }>, call: WebSearchCall) {
  const pages = [
    { endpoint: service.endpoints[0], param: 'q', parse: parseDuckDuckGoResults },
    { endpoint: service.endpoints[1], param: 'q', parse: parseBingResults },
  ];
  const misses: string[] = [];
  let unanswered: WebSearchOutcome | null = null;
  for (const page of pages) {
    const url = `${page.endpoint}?${new URLSearchParams({ [page.param]: call.query }).toString()}`;
    try {
      const response = await requestPublicText(url, call.signal, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5');
      if (response.status !== 200) {
        misses.push(`${getSourceDomain(page.endpoint)}: HTTP ${response.status}`);
        continue;
      }
      const results = page.parse(response.text).slice(0, call.limit);
      const outcome = { ok: true as const, results, endpoint: page.endpoint };
      if (results.length && call.answers(results)) return outcome;
      unanswered ??= outcome;
      misses.push(`${getSourceDomain(page.endpoint)}: ${results.length ? 'no relevant results' : 'no results'}`);
    } catch (error) {
      misses.push(`${getSourceDomain(page.endpoint)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return unanswered ?? failed('unavailable', misses.join('; '));
}

export async function searchWithService(service: WebSearchService, call: WebSearchCall): Promise<WebSearchOutcome> {
  try {
    switch (service.protocol) {
      case 'exa-mcp':
        return await searchExa(service, call);
      case 'parallel-mcp':
        return await searchParallel(service, call);
      case 'tavily':
        return await searchTavily(service, call);
      case 'brave':
        return await searchBrave(service, call);
      case 'web-page':
        return await searchWebPages(service, call);
    }
  } catch (error) {
    if (call.signal?.aborted) throw error;
    return failed('unavailable', error instanceof Error ? error.message : String(error));
  }
}
