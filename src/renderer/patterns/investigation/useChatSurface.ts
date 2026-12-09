import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readChatSurface } from '../../services/investigationArtifacts';
import { useWorkflowStore } from '../../stores/workflowStore';
import type { ChatSurfaceReadResult, InvestigationBlockView } from '@shared/types/investigationVisualReport';
import type { ElectronAPI } from '@shared/types/electron';
import type { SurfaceView } from '@shared/types/surface';

type ChatSurfaceView = SurfaceView<InvestigationBlockView>;

export type ChatSurfaceState =
  | { status: 'loading' }
  /** `entering`: the surface first appears in this mount, rather than coming back from an earlier one. */
  | { status: 'ready'; surface: ChatSurfaceView; entering: boolean }
  | { status: 'failed'; changed: boolean; detail: string };

const CACHE_LIMIT = 32;
interface CachedSurface {
  /** The investigation graph can change what the same surface spec binds to. */
  revision: string;
  surface: ChatSurfaceView;
}
/**
 * Surfaces resolved once per link and record revision, kept across remounts: a virtualized transcript remounts rows as
 * they scroll back into view, and a surface that started from loading again would flash its skeleton each time. Only a
 * resolved surface is kept; a link that failed is asked again on its next mount.
 */
const surfaces = new Map<string, CachedSurface>();
const inflightByApi = new WeakMap<ElectronAPI, Map<string, Promise<ChatSurfaceReadResult>>>();

const remember = (key: string, entry: CachedSurface) => {
  surfaces.delete(key);
  surfaces.set(key, entry);
  if (surfaces.size > CACHE_LIMIT) surfaces.delete(surfaces.keys().next().value!);
};

function readChatSurfaceDeduped(
  api: ElectronAPI | undefined,
  sessionId: string,
  link: string,
  requestKey: string,
): Promise<ChatSurfaceReadResult> {
  if (!api) return readChatSurface(api, { sessionId, link });
  let map = inflightByApi.get(api);
  if (!map) {
    map = new Map();
    inflightByApi.set(api, map);
  }
  const existing = map.get(requestKey);
  if (existing) return existing;
  const promise = readChatSurface(api, { sessionId, link }).finally(() => {
    map.delete(requestKey);
  });
  map.set(requestKey, promise);
  return promise;
}

const LOADING: ChatSurfaceState = { status: 'loading' };

function graphRevision(state: ReturnType<typeof useWorkflowStore.getState>, sessionId: string): string {
  const slice = state.activeSessionId === sessionId ? state : state.bySessionId[sessionId];
  const artifacts = slice?.tracePresentation?.rightPanel.artifacts;
  if (artifacts?.storeDegraded) return 'unavailable';
  return artifacts?.surfaceRevisions?.graph ?? '';
}

/**
 * The surface a chat answer links, as main resolves it against the session now. When the session writes a record, the
 * surface reads again and keeps showing what it had until the new answer arrives.
 */
export function useChatSurface(sessionId: string, link: string): ChatSurfaceState {
  const api = useElectronApi();
  const revision = useWorkflowStore((state) => graphRevision(state, sessionId));
  const key = `${sessionId}|${link}`;
  const [entering] = useState(() => !surfaces.has(key));
  const cached = surfaces.get(key);
  const fresh = cached?.revision === revision ? cached.surface : null;
  const requestKey = `${key}|${revision}`;
  const read = useAsyncValue(fresh ? null : requestKey, async (signal) => {
    const result = await readChatSurfaceDeduped(api, sessionId, link, requestKey);
    if (!signal.aborted && revision === graphRevision(useWorkflowStore.getState(), sessionId)) {
      if (result.ok) remember(key, { revision, surface: result.surface });
      else surfaces.delete(key);
    }
    return result;
  });
  if (fresh) return { status: 'ready', surface: fresh, entering };
  if (read.status === 'error') return { status: 'failed', changed: false, detail: errorDetail(read.error) };
  if (read.status !== 'ready') return cached ? { status: 'ready', surface: cached.surface, entering } : LOADING;
  const result = read.value;
  if (result.ok) return { status: 'ready', surface: result.surface, entering };
  return {
    status: 'failed',
    changed: result.status === 'hash-mismatch',
    detail: `${result.errorCode}: ${result.error}`,
  };
}
