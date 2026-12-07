import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readChatSurface } from '../../services/investigationArtifacts';
import { useWorkflowStore } from '../../stores/workflowStore';
import type { InvestigationBlockView } from '@shared/types/investigationVisualReport';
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

const remember = (key: string, entry: CachedSurface) => {
  surfaces.delete(key);
  surfaces.set(key, entry);
  if (surfaces.size > CACHE_LIMIT) surfaces.delete(surfaces.keys().next().value!);
};

/** The session's newest investigation record, as the right rail's projection lists them newest first. */
function useRecordRevision(sessionId: string): string {
  return useWorkflowStore((state) => {
    const presentation = state.tracePresentation;
    if (presentation?.sessionId !== sessionId) return '';
    const { rows, totalCount } = presentation.rightPanel.artifacts;
    const [newest] = rows;
    return newest ? `${totalCount}|${newest.artifactId}|${newest.contentHash}` : '';
  });
}

const LOADING: ChatSurfaceState = { status: 'loading' };

/**
 * The surface a chat answer links, as main resolves it against the session now. When the session writes a record, the
 * surface reads again and keeps showing what it had until the new answer arrives.
 */
export function useChatSurface(sessionId: string, link: string): ChatSurfaceState {
  const api = useElectronApi();
  const revision = useRecordRevision(sessionId);
  const key = `${sessionId}|${link}`;
  const [entering] = useState(() => !surfaces.has(key));
  const cached = surfaces.get(key);
  const fresh = cached?.revision === revision ? cached.surface : null;
  const read = useAsyncValue(fresh ? null : `${key}|${revision}`, async () => {
    const result = await readChatSurface(api, { sessionId, link });
    if (result.ok) remember(key, { revision, surface: result.surface });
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
