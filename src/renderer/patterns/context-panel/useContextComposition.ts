import { useState } from 'react';
import { errorCodeOf } from '@shared/errors/appError';
import { useElectronApi } from '../../hooks/useElectronApi';
import { errorDetail } from '../../lib/errorDetail';
import { useAsyncValue } from '../../lib/useAsyncValue';
import { readContextComposition } from '../../services/contextComposition';
import { useSessionStore } from '../../stores/sessionStore';
import type { ContextComposition } from '@shared/types/contextComposition';

export type ContextCompositionState =
  | { status: 'loading' }
  | { status: 'ready'; composition: ContextComposition | null }
  /** `earlierFormat`: the request was stored whole by an earlier version; reading again cannot show it. */
  | { status: 'failed'; detail: string; earlierFormat: boolean };

/** Keep the last snapshot visible while the next one for this session loads. */
export function useContextComposition(sessionId: string): ContextCompositionState {
  const api = useElectronApi();
  const revision = useSessionStore((state) => state.lastKnownUsage?.snapshotAt ?? 0);
  const value = useAsyncValue(`${sessionId}|${revision}`, () => readContextComposition(api, { sessionId }));
  const [shown, setShown] = useState<{ sessionId: string; composition: ContextComposition | null } | null>(null);
  if (value.status === 'ready' && (shown?.sessionId !== sessionId || shown.composition !== value.value)) {
    setShown({ sessionId, composition: value.value });
  }
  if (value.status === 'error') {
    return {
      status: 'failed',
      detail: errorDetail(value.error),
      earlierFormat: errorCodeOf(value.error) === 'STORAGE_SCHEMA',
    };
  }
  if (shown?.sessionId !== sessionId) return { status: 'loading' };
  return { status: 'ready', composition: shown.composition };
}
