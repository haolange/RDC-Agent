import { useState } from 'react';
import { errorCodeOf } from '@shared/errors/appError';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readContextComposition } from '../../services/contextComposition';
import { useSessionStore } from '../../stores/sessionStore';
import type { ContextComposition, ContextRequestRef } from '@shared/types/contextComposition';

export type ContextCompositionState =
  | { status: 'loading' }
  /** `pending`: another request was chosen and is still being read; the composition shown is the one before it. */
  | { status: 'ready'; composition: ContextComposition | null; pending: boolean }
  /** `earlierFormat`: the request was stored whole by an earlier version; reading again cannot show it. */
  | { status: 'failed'; detail: string; earlierFormat: boolean };

const requestKey = (request: ContextRequestRef | null) =>
  request ? `${request.scopeId}|${request.turnKey}|${request.requestId}` : 'latest';

/**
 * One request's composition, or with no request the session's latest own request, read again whenever the session
 * records another call. While a newer reading or another chosen request is on its way, the composition shown stays,
 * marked pending when it is another request's; its name comes from the composition itself, so a page never shows one
 * request under another's name. A different session starts from loading.
 */
export function useContextComposition(sessionId: string, request: ContextRequestRef | null): ContextCompositionState {
  const api = useElectronApi();
  const revision = useSessionStore((state) => (request ? 0 : (state.lastKnownUsage?.snapshotAt ?? 0)));
  const identity = `${sessionId}|${requestKey(request)}`;
  const value = useAsyncValue(`${identity}|${revision}`, () =>
    readContextComposition(api, { sessionId, ...(request ? { request } : {}) }),
  );
  const [shown, setShown] = useState<{
    sessionId: string;
    identity: string;
    composition: ContextComposition | null;
  } | null>(null);
  if (value.status === 'ready' && (shown?.identity !== identity || shown.composition !== value.value)) {
    setShown({ sessionId, identity, composition: value.value });
  }
  if (value.status === 'error') {
    return {
      status: 'failed',
      detail: errorDetail(value.error),
      earlierFormat: errorCodeOf(value.error) === 'STORAGE_SCHEMA',
    };
  }
  if (shown?.sessionId !== sessionId) return { status: 'loading' };
  return { status: 'ready', composition: shown.composition, pending: shown.identity !== identity };
}
