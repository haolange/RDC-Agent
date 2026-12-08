import type { DelegationTraceHeader, DelegationTracePage } from '@shared/types/delegationTrace';
import type { ElectronAPI } from '@shared/types/electron';

const HEADER_CACHE_LIMIT = 64;
const MAX_CONCURRENT_HEADER_READS = 4;

export interface DelegationApiCache {
  headers: Map<string, DelegationTracePage>;
  inflight: Map<string, Promise<DelegationTracePage>>;
  activeReads: number;
  waiters: Array<() => void>;
}

const delegationCaches = new WeakMap<ElectronAPI, DelegationApiCache>();

export function getDelegationHeaderCache(api: ElectronAPI): DelegationApiCache {
  let cache = delegationCaches.get(api);
  if (!cache) {
    cache = { headers: new Map(), inflight: new Map(), activeReads: 0, waiters: [] };
    delegationCaches.set(api, cache);
  }
  return cache;
}

function isSettledHeader(header: DelegationTraceHeader | null | undefined): header is DelegationTraceHeader {
  return Boolean(header && header.status !== 'running');
}

export function cacheDelegationHeaderPage(cache: DelegationApiCache, key: string, page: DelegationTracePage): void {
  if (page.error || !isSettledHeader(page.header)) {
    cache.headers.delete(key);
    return;
  }
  cache.headers.delete(key);
  cache.headers.set(key, page);
  if (cache.headers.size > HEADER_CACHE_LIMIT) {
    const oldest = cache.headers.keys().next().value;
    if (oldest !== undefined) cache.headers.delete(oldest);
  }
}

export async function readDelegationHeaderWithLimit(
  api: ElectronAPI,
  sessionId: string,
  parentToolCallId: string,
  bypassCache: boolean,
): Promise<DelegationTracePage> {
  const cache = getDelegationHeaderCache(api);
  const key = `${sessionId}:${parentToolCallId}`;
  if (bypassCache) {
    cache.headers.delete(key);
  } else {
    const cached = cache.headers.get(key);
    if (cached) {
      cache.headers.delete(key);
      cache.headers.set(key, cached);
      return cached;
    }
    const pending = cache.inflight.get(key);
    if (pending) return pending;
  }

  const run = async (): Promise<DelegationTracePage> => {
    if (cache.activeReads >= MAX_CONCURRENT_HEADER_READS) {
      await new Promise<void>((resolve) => cache.waiters.push(resolve));
    }
    cache.activeReads += 1;
    try {
      const result = await api.conversation.getDelegationTrace({
        sessionId,
        parentToolCallId,
        cursor: 0,
        pageSize: 0,
      });
      cacheDelegationHeaderPage(cache, key, result);
      return result;
    } finally {
      cache.activeReads -= 1;
      cache.waiters.shift()?.();
    }
  };

  const promise = run().finally(() => {
    if (cache.inflight.get(key) === promise) cache.inflight.delete(key);
  });
  cache.inflight.set(key, promise);
  return promise;
}
