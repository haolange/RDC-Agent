/** One search hit as every service reports it. */
export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  source?: string;
  publishedAt?: string;
}

/** Why a service gave no usable answer; the reason decides how long the chain passes it over. */
export type WebSearchFailure = 'rate_limited' | 'quota_exhausted' | 'key_invalid' | 'unavailable';

export type WebSearchOutcome =
  { ok: true; results: WebSearchResult[]; endpoint: string } | { ok: false; failure: WebSearchFailure; detail: string };

export interface WebSearchCall {
  query: string;
  limit: number;
  /** The row's key from secret storage, or null when the row has none. */
  key: string | null;
  /** Whether a set of results answers the query; the web page service tries its second page on a refusal. */
  answers: (results: readonly WebSearchResult[]) => boolean;
  signal?: AbortSignal;
}
