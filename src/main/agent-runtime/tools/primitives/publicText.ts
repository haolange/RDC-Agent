import { createHash } from 'node:crypto';
import { AppError } from '@shared/errors/appError';
import { fetchPublic, PublicRequestFailedError, type PublicFetchOptions } from '../../../runtime/net/publicEgress';
import { WEB_MAX_REDIRECTS, WEB_MAX_RESPONSE_BYTES, WEB_MAX_SOURCE_BYTES } from '../../../runtime/toolLimits';

/** One bounded public HTTP(S) read shared by web_fetch and the web search services. */
export const WEB_REQUEST_TIMEOUT_MS = 12_000;

export interface PublicTextResponse {
  finalUrl: string;
  status: number;
  statusText: string;
  bytes: number;
  truncated: boolean;
  text: string;
  bodyHash: string;
  contentType: string;
}

export async function requestPublicText(
  rawUrl: string,
  signal?: AbortSignal,
  accept = '*/*',
  responseLimit = WEB_MAX_RESPONSE_BYTES,
  request?: PublicFetchOptions['request'],
): Promise<PublicTextResponse> {
  let fetched;
  try {
    fetched = await fetchPublic(rawUrl, {
      accept,
      userAgent: 'RDC-Agent/AskReadonlyWebTool',
      maxResponseBytes: WEB_MAX_SOURCE_BYTES,
      maxRedirects: WEB_MAX_REDIRECTS,
      timeoutMs: WEB_REQUEST_TIMEOUT_MS,
      ...(request ? { request } : {}),
      signal,
    });
  } catch (error) {
    if (error instanceof PublicRequestFailedError) {
      signal?.throwIfAborted();
      throw createNetworkError(error.url, error.cause);
    }
    throw error;
  }
  const { response, finalUrl } = fetched;
  const { bytes, text, truncated, bodyHash } = await readResponseBodyLimited(response, responseLimit);
  return {
    finalUrl,
    status: response.status,
    statusText: response.statusText,
    bytes,
    truncated,
    text,
    bodyHash,
    contentType: response.headers.get('content-type') ?? '',
  };
}

async function readResponseBodyLimited(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: number; text: string; truncated: boolean; bodyHash: string }> {
  if (!response.body) {
    return { bytes: 0, text: '', truncated: false, bodyHash: createHash('sha256').digest('hex') };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  // Streaming read until done or budget exhausted.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total >= maxBytes) {
      truncated = true;
      break;
    }
    const remaining = maxBytes - total;
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      truncated = true;
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  try {
    await reader.cancel();
  } catch {
    /* ignore */
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    bytes: total,
    truncated,
    text: new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(merged),
    bodyHash: createHash('sha256').update(merged).digest('hex'),
  };
}

function createNetworkError(url: string, error: unknown): AppError {
  const host = safeHost(url);
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const cause = record.cause && typeof record.cause === 'object' ? (record.cause as Record<string, unknown>) : {};
  const causeCode = typeof cause.code === 'string' ? cause.code : '';
  const causeMessage = typeof cause.message === 'string' ? cause.message : '';
  const errorName = typeof record.name === 'string' ? record.name : '';
  const errorMessage = typeof record.message === 'string' ? record.message : String(error);
  const timedOut = errorName === 'AbortError' || /abort|timed out/i.test(`${causeMessage} ${errorMessage}`);
  const reason = timedOut
    ? `request timed out after ${WEB_REQUEST_TIMEOUT_MS}ms`
    : [causeCode, causeMessage || errorMessage].filter(Boolean).join(' - ');
  return new AppError(
    timedOut ? 'TOOL_TIMEOUT' : 'PUBLIC_REQUEST_FAILED',
    `Network request failed for ${host}: ${reason || 'unknown network error'}`,
    { cause: error },
  );
}

export function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}
