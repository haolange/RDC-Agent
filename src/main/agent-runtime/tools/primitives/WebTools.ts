import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { effectiveWebSearchServices, webSearchSecretRef } from '@shared/web-search/webSearchSettings';
import { WEB_MAX_SOURCE_BYTES } from '../../../runtime/toolLimits';
import { settingsService } from '../../../settings/settings-core/SettingsService';
import { secretStorageService } from '../../../settings/settings-core/SecretStorageService';
import { requestPublicText } from './publicText';
import { readWebTextPage, validateWebTextCursor, type WebTextCursor } from './WebTextPage';
import { cleanHtmlText } from './webSearch/htmlSearchParsers';
import {
  describeAttempt,
  runSearchChain,
  searchUnavailableError,
  type SearchAttempt,
  type SearchChainEntry,
} from './webSearch/searchChain';
import type { AgentTool } from '../../agent/AgentTool';
import type { WebSearchResult } from './webSearch/searchTypes';

interface WebFetchParams extends WebTextCursor {
  url: string;
}

interface WebSearchParams {
  query: string;
}

interface WebFetchDetails {
  kind: 'fetch';
  url: string;
  status: number;
  statusText: string;
  bytes: number;
  truncated: boolean;
  sourceHash: string;
  page: { offset: number; bytes: number; nextOffset?: number };
  title?: string;
}

interface WebSearchDetails {
  kind: 'search';
  query: string;
  /** The service row whose results these are; absent when none answered. */
  provider?: string;
  url?: string;
  resultCount: number;
  results: WebSearchResult[];
  /** Every row tried, in order, with what it returned. */
  attempts: SearchAttempt[];
}

export const webFetchTool: AgentTool<WebFetchParams, WebFetchDetails> = {
  name: 'web_fetch',
  label: 'Fetch Web Page',
  description:
    'Fetch a public UTF-8 HTTP(S) source (at most 2 MiB) in 160 KiB text pages. Results have a metadata block followed by the exact source-text block (stored artifact textPointer /content/1/text). Each call re-fetches the complete bounded source. Use page.nextOffset and the complete sourceHash as expectedSourceHash for continuation; changed bytes fail closed. offset counts UTF-16 code units, not bytes. A page is not complete source coverage. Localhost/private networks are blocked on every redirect.',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Public http or https URL to fetch.',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'UTF-16 offset from page.nextOffset; omit for the first page.',
      },
      expectedSourceHash: {
        type: 'string',
        pattern: '^[a-fA-F0-9]{64}$',
        description:
          'SHA-256 of the complete fetched UTF-8 source, required for a nonzero offset. This is not the tool-output artifact hash.',
      },
    },
    required: ['url'],
  },
  spec: {
    isReadOnly: true,
    concurrency: 'shared',
    isDestructive: false,
    sideEffect: 'network',
    category: 'web',
    requiresApproval: false,
  },
  permissionHint: 'readonly',
  effects: { network: { url: 'url' } },

  async execute(_toolCallId, params, signal) {
    const result = await fetchPublicText(params, signal);
    return {
      content: [
        { type: 'text', text: result.contentText },
        { type: 'text', text: result.sourceText },
      ],
      details: result.details,
    };
  },
};

export const webSearchTool: AgentTool<WebSearchParams, WebSearchDetails> = {
  name: 'web_search',
  label: 'Search Web',
  description:
    'Search the public web through the search services set in Settings, tried in order until one returns results that mention the query, and return discovery results with the service that answered. Describe the page you want in natural words; identifiers in code are searched as written. Use web_fetch on selected source pages before factual summaries, especially latest/current/today requests.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query. Do not include secrets or private file contents.',
      },
    },
    required: ['query'],
  },
  spec: {
    isReadOnly: true,
    concurrency: 'shared',
    isDestructive: false,
    sideEffect: 'network',
    category: 'web',
    requiresApproval: false,
  },
  permissionHint: 'readonly',
  effects: { network: {} },

  async execute(_toolCallId, params, signal) {
    const query = params.query.trim();
    if (!query) {
      throw new AppError('TOOL_ARGUMENTS_INVALID', 'Search query cannot be empty.');
    }
    return searchWeb(query, signal);
  },
};

function extractHtmlTitle(text: string): string | undefined {
  const match = text.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return undefined;
  const title = cleanHtmlText(match[1]).replace(/\s+/g, ' ').trim();
  return title ? title.slice(0, 160) : undefined;
}

async function fetchPublicText(
  params: WebFetchParams,
  signal?: AbortSignal,
): Promise<{
  contentText: string;
  sourceText: string;
  details: WebFetchDetails;
}> {
  const cursor = validateWebTextCursor(params);
  const response = await requestPublicText(
    params.url,
    signal,
    'text/plain,text/markdown,text/html,application/json;q=0.9,*/*;q=0.5',
    WEB_MAX_SOURCE_BYTES,
  );
  if (response.bytes === 0)
    throw new AppError('WEB_SOURCE_EMPTY', `Web source returned no content (HTTP ${response.status}).`);
  if (response.truncated)
    throw new AppError('WEB_SOURCE_UNREADABLE', `Web source exceeds the ${WEB_MAX_SOURCE_BYTES} byte source limit.`);
  if (createHash('sha256').update(response.text, 'utf8').digest('hex') !== response.bodyHash) {
    throw new AppError(
      'WEB_SOURCE_UNREADABLE',
      'Web source is not valid UTF-8; replacement text is not original source evidence.',
    );
  }
  const selected = readWebTextPage(response.text, response.bodyHash, cursor);
  const title = extractHtmlTitle(response.text);
  return {
    contentText: [
      `URL: ${response.finalUrl}`,
      title ? `Title: ${title}` : '',
      `Status: ${response.status} ${response.statusText}`,
      `Source: ${response.bytes} bytes; sha256:${response.bodyHash}`,
      `Page: UTF-16 offset ${selected.page.offset}; ${selected.page.bytes} UTF-8 bytes`,
      selected.truncated
        ? `Continue: offset=${selected.page.nextOffset}; expectedSourceHash=${response.bodyHash}`
        : 'End of source.',
      'Exact source page follows in the second text block; artifact textPointer: /content/1/text.',
    ]
      .filter(Boolean)
      .join('\n'),
    sourceText: selected.text,
    details: {
      kind: 'fetch',
      url: response.finalUrl,
      status: response.status,
      statusText: response.statusText,
      bytes: response.bytes,
      truncated: selected.truncated,
      sourceHash: response.bodyHash,
      page: selected.page,
      ...(title ? { title } : {}),
    },
  };
}

/** The enabled rows of the user's list with their keys; a key that cannot be read leaves its row untried. */
function searchEntries(): SearchChainEntry[] {
  return effectiveWebSearchServices(settingsService.snapshot().user.tooling.webSearch)
    .filter((entry) => entry.enabled)
    .map((entry) => {
      try {
        return { ...entry, key: secretStorageService.getSecret(webSearchSecretRef(entry.id)) || null };
      } catch (error) {
        return { ...entry, key: null, keyUnavailable: error instanceof Error ? error.message : String(error) };
      }
    });
}

function formatResult(result: WebSearchResult, index: number): string[] {
  const meta = [
    result.source ? `Source: ${result.source}` : '',
    result.publishedAt ? `Date: ${result.publishedAt}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
  return [
    `${index + 1}. ${result.title}`,
    `   ${result.url}`,
    meta ? `   ${meta}` : '',
    result.snippet ? `   ${result.snippet}` : '',
  ].filter(Boolean);
}

async function searchWeb(
  query: string,
  signal?: AbortSignal,
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: WebSearchDetails }> {
  const chain = await runSearchChain(query, searchEntries(), signal);
  const searched = chain.attempts.some((attempt) =>
    ['answered', 'no_results', 'no_relevant_results'].includes(attempt.outcome),
  );
  if (!searched) throw searchUnavailableError(query, chain.attempts);
  const passed = chain.attempts.filter((attempt) => attempt.outcome !== 'answered');
  const text = chain.served
    ? [
        `Search query: ${query}`,
        `Service: ${chain.served.label}`,
        ...(passed.length ? [`Tried first: ${passed.map(describeAttempt).join('; ')}`] : []),
        `Results: ${chain.results.length}`,
        '',
        ...chain.results.flatMap(formatResult),
      ]
    : [
        `Search query: ${query}`,
        'No relevant results: every service that searched returned nothing that mentions the query.',
        `Tried: ${chain.attempts.map(describeAttempt).join('; ')}`,
        'This is an empty search, not a finding; a differently worded query may still find sources.',
      ];
  return {
    content: [{ type: 'text', text: text.join('\n') }],
    details: {
      kind: 'search',
      query,
      ...(chain.served ? { provider: chain.served.label, url: chain.served.endpoint } : {}),
      resultCount: chain.results.length,
      results: chain.results,
      attempts: chain.attempts,
    },
  };
}
