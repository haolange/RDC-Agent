export const MAX_SESSION_CACHE_SIZE = 16;

export interface SessionCacheState<Slice> {
  activeSessionId: string | null;
  bySessionId: Record<string, Slice>;
  lruOrder: string[];
}

export function touchSessionLru(order: readonly string[], sessionId: string): string[] {
  return [...order.filter((id) => id !== sessionId), sessionId];
}

export function evictInactiveSessions<T>(
  bySessionId: Record<string, T>,
  lruOrder: readonly string[],
  activeSessionId: string | null,
  isProtected: (sessionId: string, slice: T) => boolean,
  maxSize = MAX_SESSION_CACHE_SIZE,
): { bySessionId: Record<string, T>; lruOrder: string[] } {
  const presentOrder = lruOrder.filter((id) => Object.prototype.hasOwnProperty.call(bySessionId, id));
  const keys = Object.keys(bySessionId);
  if (keys.length <= maxSize) {
    return { bySessionId, lruOrder: presentOrder };
  }
  const nextBySession = { ...bySessionId };
  let excess = keys.length - maxSize;
  const nextOrder: string[] = [];
  for (const id of presentOrder) {
    const slice = nextBySession[id];
    if (excess > 0 && id !== activeSessionId && slice !== undefined && !isProtected(id, slice)) {
      delete nextBySession[id];
      excess -= 1;
    } else {
      nextOrder.push(id);
    }
  }
  if (excess > 0) {
    for (const id of Object.keys(nextBySession)) {
      if (excess <= 0) break;
      const slice = nextBySession[id];
      if (id !== activeSessionId && slice !== undefined && !isProtected(id, slice) && !nextOrder.includes(id)) {
        delete nextBySession[id];
        excess -= 1;
      }
    }
  }
  return { bySessionId: nextBySession, lruOrder: nextOrder };
}

/** Switches `activeSessionId`, snapshots the outgoing active slice, and evicts oldest unprotected sessions. */
export function activateSessionSlice<Slice extends object, State extends SessionCacheState<Slice>>(
  state: State,
  nextSessionId: string | null,
  emptySlice: () => Slice,
  extractActive: (state: State) => Slice,
  isProtected: (sessionId: string, slice: Slice) => boolean,
): Slice & SessionCacheState<Slice> {
  const nextBySession: Record<string, Slice> = { ...state.bySessionId };
  let nextOrder = state.lruOrder;
  if (state.activeSessionId && state.activeSessionId !== nextSessionId) {
    nextBySession[state.activeSessionId] = extractActive(state);
    nextOrder = touchSessionLru(nextOrder, state.activeSessionId);
  }
  const activeSlice =
    nextSessionId && nextSessionId === state.activeSessionId
      ? extractActive(state)
      : nextSessionId
        ? (nextBySession[nextSessionId] ?? emptySlice())
        : emptySlice();
  if (nextSessionId) {
    nextBySession[nextSessionId] = activeSlice;
    nextOrder = touchSessionLru(nextOrder, nextSessionId);
  }
  const evicted = evictInactiveSessions(nextBySession, nextOrder, nextSessionId, isProtected);
  return {
    ...activeSlice,
    activeSessionId: nextSessionId,
    bySessionId: evicted.bySessionId,
    lruOrder: evicted.lruOrder,
  };
}

/** Updates one session's cached slice and mirrors into top-level fields when that session is active. */
export function updateSessionSlice<Slice extends object, State extends SessionCacheState<Slice>>(
  state: State,
  sessionId: string,
  emptySlice: () => Slice,
  extractActive: (state: State) => Slice,
  updater: (slice: Slice) => Slice,
  isProtected: (sessionId: string, slice: Slice) => boolean,
): (Slice & SessionCacheState<Slice>) | SessionCacheState<Slice> {
  const base =
    state.activeSessionId === sessionId ? extractActive(state) : (state.bySessionId[sessionId] ?? emptySlice());
  const nextSlice = updater(base);
  const nextBySession = { ...state.bySessionId, [sessionId]: nextSlice };
  const nextOrder = touchSessionLru(state.lruOrder, sessionId);
  const evicted = evictInactiveSessions(nextBySession, nextOrder, state.activeSessionId, isProtected);
  const cachePatch: SessionCacheState<Slice> = {
    activeSessionId: state.activeSessionId,
    bySessionId: evicted.bySessionId,
    lruOrder: evicted.lruOrder,
  };
  return state.activeSessionId === sessionId ? { ...nextSlice, ...cachePatch } : cachePatch;
}

/** Syncs top-level mutations back into `bySessionId[activeSessionId]` when an active session is mounted. */
export function applyActiveSlicePatch<Slice extends object, State extends SessionCacheState<Slice>>(
  state: State,
  patch: Partial<Slice>,
  extractActive: (state: State) => Slice,
  isProtected: (sessionId: string, slice: Slice) => boolean,
): Partial<Slice> | (Partial<Slice> & Pick<SessionCacheState<Slice>, 'bySessionId' | 'lruOrder'>) {
  const activeId = state.activeSessionId;
  if (!activeId) return patch;
  const nextSlice = { ...extractActive(state), ...patch };
  const evicted = evictInactiveSessions(
    { ...state.bySessionId, [activeId]: nextSlice },
    touchSessionLru(state.lruOrder, activeId),
    activeId,
    isProtected,
  );
  return { ...patch, bySessionId: evicted.bySessionId, lruOrder: evicted.lruOrder };
}

/** Deletes a removed session from cache, clearing top-level state if it was active. */
export function removeSessionSlice<Slice extends object, State extends SessionCacheState<Slice>>(
  state: State,
  sessionId: string,
  emptySlice: () => Slice,
): (Slice & SessionCacheState<Slice>) | Pick<SessionCacheState<Slice>, 'bySessionId' | 'lruOrder'> {
  const nextBySession = { ...state.bySessionId };
  delete nextBySession[sessionId];
  const nextOrder = state.lruOrder.filter((id) => id !== sessionId);
  if (state.activeSessionId === sessionId) {
    return {
      ...emptySlice(),
      activeSessionId: null,
      bySessionId: nextBySession,
      lruOrder: nextOrder,
    };
  }
  return { bySessionId: nextBySession, lruOrder: nextOrder };
}
