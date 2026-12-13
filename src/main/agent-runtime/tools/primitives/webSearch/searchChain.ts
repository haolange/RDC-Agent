import { AppError } from '@shared/errors/appError';
import { webSearchService } from '@shared/web-search/searchServiceCatalog';
import { queryTerms, resultsAnswerQuery } from './searchRelevance';
import { searchWithService } from './searchServiceAdapters';
import type { WebSearchServiceEntry } from '@shared/types/settings';
import type { WebSearchFailure, WebSearchResult } from './searchTypes';

/**
 * The user's search services tried in order. A row that is rate limited, out of quota, refused its key or did not
 * answer is passed over for a while, so the next search goes straight to a working one. A response whose results all
 * miss the query counts as no answer and the next row is tried. When none answers, the caller learns why each failed.
 */
export const WEB_SEARCH_RESULT_LIMIT = 6;

const PASS_OVER_MS: Record<WebSearchFailure, number> = {
  rate_limited: 2 * 60_000,
  quota_exhausted: 30 * 60_000,
  key_invalid: 30 * 60_000,
  unavailable: 60_000,
};

const passedOver = new Map<string, { until: number; reason: string }>();

/** A row the user just changed (a new key, a check) is tried again at once. */
export function clearSearchPassOver(entryId: string): void {
  passedOver.delete(entryId);
}

export interface SearchChainEntry extends WebSearchServiceEntry {
  key: string | null;
  /** Why the key could not be read (secret storage unavailable); the row is then not tried. */
  keyUnavailable?: string;
}

export interface SearchAttempt {
  label: string;
  outcome: 'answered' | 'no_results' | 'no_relevant_results' | 'key_missing' | 'passed_over' | WebSearchFailure;
  detail?: string;
}

export interface SearchChainResult {
  results: WebSearchResult[];
  /** The row whose results are returned; absent when no row answered. */
  served?: { label: string; endpoint: string };
  attempts: SearchAttempt[];
}

const FAILURE_TEXT: Record<SearchAttempt['outcome'], string> = {
  answered: 'answered',
  no_results: 'no results',
  no_relevant_results: 'results did not mention the query',
  key_missing: 'needs a key',
  passed_over: 'skipped after a recent failure',
  rate_limited: 'rate limited',
  quota_exhausted: 'quota used up',
  key_invalid: 'key refused',
  unavailable: 'unavailable',
};

export function describeAttempt(attempt: SearchAttempt): string {
  return `${attempt.label}: ${FAILURE_TEXT[attempt.outcome]}${attempt.detail ? ` (${attempt.detail})` : ''}`;
}

export async function runSearchChain(
  query: string,
  entries: readonly SearchChainEntry[],
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<SearchChainResult> {
  const terms = queryTerms(query);
  const answers = (results: readonly WebSearchResult[]) => resultsAnswerQuery(results, terms);
  const attempts: SearchAttempt[] = [];
  for (const entry of entries) {
    const label = entry.label;
    const skip = passedOver.get(entry.id);
    if (skip && skip.until > now()) {
      attempts.push({ label, outcome: 'passed_over', detail: skip.reason });
      continue;
    }
    const service = webSearchService(entry.kind);
    if (entry.keyUnavailable || (service.key === 'required' && !entry.key)) {
      attempts.push({
        label,
        outcome: 'key_missing',
        ...(entry.keyUnavailable ? { detail: entry.keyUnavailable } : {}),
      });
      continue;
    }
    const outcome = await searchWithService(service, {
      query,
      limit: WEB_SEARCH_RESULT_LIMIT,
      key: entry.key,
      answers,
      signal,
    });
    if (!outcome.ok) {
      attempts.push({ label, outcome: outcome.failure, detail: outcome.detail });
      passedOver.set(entry.id, { until: now() + PASS_OVER_MS[outcome.failure], reason: FAILURE_TEXT[outcome.failure] });
      continue;
    }
    if (outcome.results.length === 0 || !answers(outcome.results)) {
      attempts.push({ label, outcome: outcome.results.length ? 'no_relevant_results' : 'no_results' });
      continue;
    }
    attempts.push({ label, outcome: 'answered' });
    return {
      results: outcome.results.slice(0, WEB_SEARCH_RESULT_LIMIT),
      served: { label, endpoint: outcome.endpoint },
      attempts,
    };
  }
  return { results: [], attempts };
}

/** No row searched at all: every one failed, lacked a key or was passed over. */
export function searchUnavailableError(query: string, attempts: readonly SearchAttempt[]): AppError {
  return new AppError(
    'PUBLIC_REQUEST_FAILED',
    attempts.length
      ? `web search is unavailable for "${query}": ${attempts.map(describeAttempt).join('; ')}.`
      : `web search has no enabled service for "${query}"; the user enables one in Settings › Tools.`,
  );
}
