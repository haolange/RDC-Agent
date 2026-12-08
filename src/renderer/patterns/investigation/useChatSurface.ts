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
  /** The session's newest record when the surface was resolved; a newer one may change what it binds. */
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

/**
 * The surface a chat answer links, as main resolves it against the session now. When the session writes a record, the
 * surface reads again and keeps showing what it had until the new answer arrives.
 */
export function useChatSurface(sessionId: string, link: string): ChatSurfaceState {
  const api = useElectronApi();
  const revision = useWorkflowStore((state) => {
    const slice = state.activeSessionId === sessionId ? state : (state.bySessionId[sessionId] ?? null);
    const presentation = slice?.tracePresentation;
    if (!presentation) return '';
    const { rows, totalCount } = presentation.rightPanel.artifacts;
    const [newest] = rows;
    return newest ? `${totalCount}|${newest.artifactId}|${newest.contentHash}` : '';
  });
  const waitingForTrace = useWorkflowStore((state) => {
    const slice = state.activeSessionId === sessionId ? state : (state.bySessionId[sessionId] ?? null);
    return Boolean(slice && !slice.tracePresentation && slice.traceLoad.status === 'loading');
  });
  const key = `${sessionId}|${link}`;
  const [entering] = useState(() => !surfaces.has(key));
  const cached = surfaces.get(key);
  const fresh = cached?.revision === revision ? cached.surface : null;
  const requestKey = `${key}|${revision}`;
  const read = useAsyncValue(fresh || waitingForTrace ? null : requestKey, async () => {
    const result = await readChatSurfaceDeduped(api, sessionId, link, requestKey);
    if (result.ok) remember(key, { revision, surface: result.surface });
    return result;
  });
  if (fresh) return { status: 'ready', surface: fresh, entering };
  if (waitingForTrace) return LOADING;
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
