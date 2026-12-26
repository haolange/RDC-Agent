import { webHostname } from '@shared/utils/webUrl';
import { humanizeError } from '../../i18n/humanizeError';
import { toRecord, readNestedValue, stringifyPreview, parsePreview } from './workProcessContentText';
import { normalizeToolName } from './workProcessToolCatalog';
import type { Translator } from '../../i18n/messages';
import type { WorkProcessRowStatus, WorkProcessWebPage } from './workProcessTypes';

/**
 * A result's excerpt as plain prose. Search services pass page markdown through (headings, code fences, emphasis,
 * quotes, link targets); the opened search shows what the page says, not its markup.
 */
export const readableExcerpt = (text: string): string =>
  text
    .replace(/```[\w+-]*/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    .replace(/(^|\s)>\s+/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();

export const getDetailsRecord = (
  record: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null => {
  if (!record) return null;
  return (
    toRecord(record.details) ??
    toRecord(readNestedValue(record, ['data', 'details'])) ??
    toRecord(readNestedValue(record, ['result', 'details']))
  );
};

const getRecordArray = (value: unknown): Array<Record<string, unknown>> => {
  if (!Array.isArray(value)) return [];
  return value.map(toRecord).filter((entry): entry is Record<string, unknown> => Boolean(entry));
};

const pageState = (status: WorkProcessRowStatus): WorkProcessWebPage['state'] =>
  status === 'error' || status === 'cancelled'
    ? 'failed'
    : status === 'complete' || status === 'skipped'
      ? 'done'
      : 'pending';

function webFailureText(result: unknown, empty: boolean, t: Translator) {
  if (empty) return t('errors.WEB_SOURCE_EMPTY');
  const code = readNestedValue(toRecord(result) ?? {}, ['error', 'details', 'code']);
  return humanizeError(code, t, 'chat.webPageUnavailable');
}

export interface WebToolPresentation {
  /** Search results, or the one page a read targets, in order. */
  webPages?: WorkProcessWebPage[];
  /** The query a search ran. */
  webQuery?: string;
}

/**
 * Pages and query for web_fetch and web_search, from the tool's details or, after the result was offloaded to a session
 * file, from the display gist the offload kept. A running call already shows the page or query from its arguments.
 */
export const extractWebToolPresentation = (
  toolName: string,
  parsedResult: unknown,
  argsPreview: string | undefined,
  status: WorkProcessRowStatus,
  t?: Translator,
): WebToolPresentation => {
  const normalized = normalizeToolName(toolName);
  if (normalized !== 'web_fetch' && normalized !== 'web_search') return {};
  const details = getDetailsRecord(toRecord(parsedResult));
  const display = toRecord(details?.display);
  const args = toRecord(parsePreview(argsPreview));
  const source = display ?? details;
  if (normalized === 'web_search') return searchPresentation(source, args);
  const state = pageState(status);
  const url = stringifyPreview(source?.url ?? args?.url);
  if (!url) return {};
  const title = stringifyPreview(source?.title) || undefined;
  const statusCode = typeof source?.status === 'number' && Number.isFinite(source.status) ? source.status : undefined;
  const bytes = typeof details?.bytes === 'number' && Number.isFinite(details.bytes) ? details.bytes : undefined;
  const empty = bytes === 0 || statusCode === 204 || statusCode === 205 || statusCode === 304;
  const failed = state === 'failed' || empty || (statusCode !== undefined && statusCode >= 400);
  const failure = failed && t ? webFailureText(parsedResult, empty, t) : undefined;
  return {
    webPages: [{ url, domain: webHostname(url), title, failure, state: failed ? 'failed' : state }],
  };
};

function searchPresentation(
  source: Record<string, unknown> | null,
  args: Record<string, unknown> | null,
): WebToolPresentation {
  const webQuery = stringifyPreview(source?.query ?? args?.query) || undefined;
  const results = getRecordArray(source?.results);
  const webPages = results.flatMap((result) => {
    const url = stringifyPreview(result.url);
    if (!url) return [];
    const title = stringifyPreview(result.title) || undefined;
    const snippet = readableExcerpt(stringifyPreview(result.snippet)) || undefined;
    return [{ url, domain: webHostname(url), title, snippet, state: 'done' as const }];
  });
  return { ...(webQuery ? { webQuery } : {}), ...(webPages.length ? { webPages } : {}) };
}
