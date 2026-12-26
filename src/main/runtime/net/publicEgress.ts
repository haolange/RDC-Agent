import { AppError } from '@shared/errors/appError';
import { requestPinned } from './pinnedTransport';
import { pinPublicUrl, PublicUrlDeniedError } from './publicAddress';

export { PublicUrlDeniedError } from './publicAddress';

/** The request to a validated public address did not complete: network failure, timeout, abort or a broken redirect. */
export class PublicRequestFailedError extends AppError {
  constructor(
    readonly url: string,
    cause: unknown,
  ) {
    super('PUBLIC_REQUEST_FAILED', `${url}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'PublicRequestFailedError';
  }
}

export interface PublicFetchOptions {
  accept: string;
  userAgent: string;
  maxResponseBytes: number;
  maxRedirects: number;
  timeoutMs: number;
  /** Every hop, redirects included, must stay on https. */
  httpsOnly?: boolean;
  /**
   * A request that carries a body or credentials (a search API call). It goes once to exactly this https URL: a
   * redirect fails rather than carry the body or a key to another address.
   */
  request?: { method: 'GET' | 'POST'; headers: Readonly<Record<string, string>>; body?: string };
  signal?: AbortSignal;
}

export interface PublicFetchResult {
  response: Response;
  finalUrl: string;
}

/**
 * The one way main reaches the public web for content (web_fetch, web_search, remote images, favicons). Each hop is
 * validated and DNS-pinned before connecting, redirects are followed manually and re-validated, cookies are never sent,
 * and the body is bounded while it is received. A URL or redirect target that is not public raises
 * `PublicUrlDeniedError` before any byte is sent to it; a failure after validation raises `PublicRequestFailedError`.
 */
export async function fetchPublic(rawUrl: string, options: PublicFetchOptions): Promise<PublicFetchResult> {
  options.signal?.throwIfAborted();
  const carried = options.request;
  const httpsOnly = options.httpsOnly === true || carried !== undefined;
  const maxRedirects = carried ? 0 : options.maxRedirects;
  let current = await pinPublicUrl(rawUrl, { httpsOnly });
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  );
  const abort = (): void => controller.abort(options.signal?.reason ?? new Error('Request aborted'));
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      let response: Response;
      try {
        response = await requestPinned(current, {
          redirect: 'manual',
          signal: controller.signal,
          maxResponseBytes: options.maxResponseBytes,
          headers: { ...carried?.headers, Accept: options.accept, 'User-Agent': options.userAgent },
          ...(carried ? { method: carried.method, body: carried.body ?? null } : {}),
        });
      } catch (error) {
        throw new PublicRequestFailedError(current.href, error);
      }
      if (response.status < 300 || response.status === 304 || response.status >= 400)
        return { response, finalUrl: current.href };
      if (carried)
        throw new PublicRequestFailedError(
          current.href,
          new Error(`Redirect ${response.status} refused: a request with a body or key is not sent on`),
        );
      const location = response.headers.get('location');
      if (!location) throw new PublicRequestFailedError(current.href, new Error('Redirect missing Location header'));
      current = await pinPublicUrl(new URL(location, current.href).toString(), { httpsOnly });
    }
    throw new PublicRequestFailedError(current.href, new Error(`Too many redirects (>${maxRedirects})`));
  } catch (error) {
    if (error instanceof PublicUrlDeniedError || error instanceof PublicRequestFailedError) throw error;
    throw new PublicRequestFailedError(current.href, error);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
