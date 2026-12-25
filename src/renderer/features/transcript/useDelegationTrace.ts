import React from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { RevisionLanes } from '../../lib/revisionLanes';
import {
  cacheDelegationHeaderPage,
  getDelegationHeaderCache,
  readDelegationHeaderWithLimit,
} from './delegationHeaderCache';
import type {
  DelegationTraceChange,
  DelegationTraceHeader,
  DelegationTracePage,
  DelegationTraceStep,
} from '@shared/types/delegationTrace';

const empty: DelegationTracePage = { header: null, steps: [], nextCursor: null, total: 0, revision: 0 };
const PAGE_SIZE = 40;
const UPDATE_PAGE_SIZE = 120;
const READ_FAILED = 'DELEGATION_TRACE_READ_FAILED';

interface PageRequest {
  cursor: number;
  pageSize: number;
  sinceRevision?: number;
}

/** What the async reads need without re-subscribing: the newest head, the loaded window and the read in flight. */
interface LiveTrace {
  header: DelegationTraceHeader | null;
  earliest: number | null;
  historyOpen: boolean;
  /** The revision and step count the loaded steps were last read at. */
  synced: { revision: number; total: number };
  busy: boolean;
  /** A change arrived while a read was in flight: one more read follows it. */
  pending: boolean;
}

/** Read after an await: a change event may have arrived while the read was in flight. */
function changedMeanwhile(state: LiveTrace): boolean {
  return state.pending;
}

function sameIdentity(a: DelegationTraceHeader | null, b: DelegationTraceHeader | null): boolean {
  return (
    !!a &&
    !!b &&
    a.childSessionId === b.childSessionId &&
    a.executionId === b.executionId &&
    a.generation === b.generation
  );
}

/** The newer of two heads of the same record; an event can overtake a read that started before it. */
function newerHeader(current: DelegationTraceHeader | null, incoming: DelegationTraceHeader | null) {
  return current && incoming && current.revision > incoming.revision ? current : incoming;
}

/**
 * Applies the steps changed since the last sync to the loaded tail. A loaded step is replaced in place. The record's
 * order only grows at its end, so of the steps not loaded, the newest `added` are new and are appended; the others lie
 * before the loaded window and are read when the person loads earlier steps.
 */
function mergeUpdates(steps: DelegationTraceStep[], updates: DelegationTraceStep[], added: number) {
  const position = new Map(steps.map((step, index) => [step.id, index]));
  const merged = [...steps];
  const unknown: DelegationTraceStep[] = [];
  for (const step of updates) {
    const index = position.get(step.id);
    if (index === undefined) unknown.push(step);
    else merged[index] = step;
  }
  return [...merged, ...unknown.slice(unknown.length - Math.min(added, unknown.length))];
}

/**
 * A delegation card's record. The head arrives with every change event, so a card whose history is collapsed reads
 * nothing while the child runs. With the history open, the newest page is read once, and each change after that costs
 * one read of the steps changed since the last one (`sinceRevision`), applied as a transition without a loading state.
 */
export function useDelegationTrace(
  sessionId: string | null | undefined,
  parentToolCallId: string,
  historyOpen: boolean,
) {
  const api = useElectronApi();
  const [page, setPage] = React.useState<DelegationTracePage>(empty);
  const [headerLoading, setHeaderLoading] = React.useState(Boolean(sessionId));
  const [loading, setLoading] = React.useState(false);
  const [earliest, setEarliest] = React.useState<number | null>(null);
  const [reloads, setReloads] = React.useState(0);
  const live = React.useRef<LiveTrace>({
    header: null,
    earliest: null,
    historyOpen,
    synced: { revision: 0, total: 0 },
    busy: false,
    pending: false,
  });
  live.current.historyOpen = historyOpen;
  // A new identity, another execution or a retry begins a new read epoch on the lane; a stale epoch applies nothing.
  const [reads] = React.useState(() => new RevisionLanes());
  const epoch = React.useRef(0);

  const startEpoch = React.useCallback(
    (header: DelegationTraceHeader | null) => {
      epoch.current = reads.begin('trace');
      live.current = {
        ...live.current,
        header,
        earliest: null,
        synced: { revision: 0, total: 0 },
        busy: false,
        pending: false,
      };
      setEarliest(null);
      setLoading(false);
      return epoch.current;
    },
    [reads],
  );

  const request = React.useCallback(
    (read: number, pageRequest: PageRequest): Promise<DelegationTracePage | null> => {
      if (!api || !sessionId) return Promise.resolve(null);
      if (pageRequest.cursor === 0 && pageRequest.pageSize === 0 && pageRequest.sinceRevision === undefined) {
        return readDelegationHeaderWithLimit(api, sessionId, parentToolCallId, reloads > 0).then((result) =>
          reads.isLatest('trace', read) ? result : null,
        );
      }
      return api.conversation.getDelegationTrace({ sessionId, parentToolCallId, ...pageRequest }).then((result) => {
        if (result.header) {
          cacheDelegationHeaderPage(getDelegationHeaderCache(api), `${sessionId}:${parentToolCallId}`, {
            ...result,
            steps: [],
            nextCursor: null,
          });
        }
        return reads.isLatest('trace', read) ? result : null;
      });
    },
    [api, sessionId, parentToolCallId, reads, reloads],
  );

  const fail = React.useCallback(
    (read: number, result?: DelegationTracePage) => {
      if (!reads.isLatest('trace', read)) return;
      live.current.busy = false;
      setHeaderLoading(false);
      setLoading(false);
      setPage((current) => ({
        ...current,
        error: result?.error ?? READ_FAILED,
        errorDetail: result?.errorDetail,
      }));
    },
    [reads],
  );

  /** Reads every page from `cursor` on; null when the epoch went stale or a page reported an error (shown). */
  const readPages = React.useCallback(
    async (read: number, first: PageRequest) => {
      const pages: DelegationTracePage[] = [];
      let next: PageRequest | null = first;
      while (next) {
        const result = await request(read, next);
        if (!result) return null;
        if (result.error) {
          fail(read, result);
          return null;
        }
        pages.push(result);
        next =
          result.nextCursor === null
            ? null
            : { cursor: result.nextCursor, pageSize: UPDATE_PAGE_SIZE, sinceRevision: first.sinceRevision };
      }
      return { first: pages[0]!, last: pages.at(-1)!, steps: pages.flatMap((result) => result.steps) };
    },
    [request, fail],
  );

  // Reads the steps changed since the last sync; a change that arrives meanwhile runs one more read after it.
  const sync = React.useCallback(async (): Promise<void> => {
    const read = epoch.current;
    const state = live.current;
    if (state.busy) {
      state.pending = true;
      return;
    }
    state.busy = true;
    state.pending = false;
    try {
      const since = state.synced.revision;
      const result = await readPages(read, { cursor: 0, pageSize: UPDATE_PAGE_SIZE, sinceRevision: since });
      if (!result) return;
      const added = Math.max(0, result.last.total - state.synced.total);
      state.synced = { revision: result.first.revision, total: result.last.total };
      state.header = newerHeader(state.header, result.first.header);
      React.startTransition(() =>
        setPage((current) => ({
          header: newerHeader(current.header, result.first.header),
          steps: mergeUpdates(current.steps, result.steps, added),
          nextCursor: null,
          total: Math.max(current.total, result.last.total),
          revision: Math.max(current.revision, result.first.revision),
        })),
      );
      state.busy = false;
      if (changedMeanwhile(state)) void sync();
    } catch {
      fail(read);
    }
  }, [readPages, fail]);

  // Reads the newest page, and any steps written past it meanwhile, so the loaded window is the record's tail.
  const loadTail = React.useCallback(async (): Promise<void> => {
    const read = epoch.current;
    const state = live.current;
    if (!state.header || state.busy) return;
    state.busy = true;
    state.pending = false;
    setLoading(true);
    const start = Math.max(0, state.header.total - PAGE_SIZE);
    try {
      const result = await readPages(read, { cursor: start, pageSize: PAGE_SIZE });
      if (!result) return;
      state.synced = { revision: result.first.revision, total: result.last.total };
      state.header = newerHeader(state.header, result.first.header);
      state.earliest = start;
      const header = state.header;
      setPage({
        header,
        steps: result.steps,
        nextCursor: null,
        total: result.last.total,
        revision: result.first.revision,
      });
      setEarliest(start);
      setLoading(false);
      state.busy = false;
      if (changedMeanwhile(state)) void sync();
    } catch {
      fail(read);
    }
  }, [readPages, fail, sync]);

  // A new identity or a retry starts over: the head, then the newest page when the history is open.
  React.useEffect(() => {
    const read = startEpoch(null);
    setPage(empty);
    setHeaderLoading(Boolean(sessionId));
    request(read, { cursor: 0, pageSize: 0 })
      .then((head) => {
        if (!head) return;
        const header = newerHeader(live.current.header, head.header);
        live.current.header = header;
        setHeaderLoading(false);
        setPage((current) => ({
          ...current,
          header,
          total: Math.max(current.total, head.total),
          revision: Math.max(current.revision, head.revision),
          error: head.error,
          errorDetail: head.errorDetail,
        }));
        if (live.current.historyOpen && !head.error) void loadTail();
      })
      .catch(() => fail(read));
    return () => reads.forget('trace');
  }, [reads, startEpoch, request, sessionId, reloads, loadTail, fail]);

  // Opening the history reads the newest page the first time and only what changed meanwhile after that.
  React.useEffect(() => {
    if (!historyOpen || !live.current.header) return;
    if (live.current.earliest === null) void loadTail();
    else void sync();
  }, [historyOpen, loadTail, sync]);

  const onChange = React.useCallback(
    (event: DelegationTraceChange) => {
      const state = live.current;
      if (state.header && event.revision <= state.header.revision) return;
      if (api && sessionId) {
        cacheDelegationHeaderPage(getDelegationHeaderCache(api), `${sessionId}:${parentToolCallId}`, {
          header: event.header,
          steps: [],
          nextCursor: null,
          total: event.header.total,
          revision: event.revision,
        });
      }
      setHeaderLoading(false);
      if (state.header && !sameIdentity(state.header, event.header)) {
        // Another execution of the same call: its steps are a different record.
        startEpoch(event.header);
        setPage({ ...empty, header: event.header, total: event.header.total, revision: event.revision });
        if (state.historyOpen) void loadTail();
        return;
      }
      state.header = event.header;
      React.startTransition(() =>
        setPage((current) => ({
          ...current,
          header: newerHeader(current.header, event.header),
          total: Math.max(current.total, event.header.total),
          revision: Math.max(current.revision, event.revision),
        })),
      );
      if (state.historyOpen && (state.earliest !== null || state.busy)) void sync();
    },
    [api, sessionId, parentToolCallId, startEpoch, loadTail, sync],
  );

  React.useEffect(() => {
    if (!sessionId || !api) return;
    return api.events.onDelegationTraceChanged((event) => {
      if (event.sessionId === sessionId && event.parentToolCallId === parentToolCallId) onChange(event);
    });
  }, [api, sessionId, parentToolCallId, onChange]);

  const loadEarlier = React.useCallback(async () => {
    if (earliest === null || earliest <= 0 || loading) return;
    const read = epoch.current;
    setLoading(true);
    try {
      const start = Math.max(0, earliest - PAGE_SIZE);
      const earlier = await request(read, { cursor: start, pageSize: earliest - start });
      if (!earlier || !sameIdentity(live.current.header, earlier.header)) return;
      setPage((current) => ({ ...current, steps: [...earlier.steps, ...current.steps] }));
      live.current.earliest = start;
      setEarliest(start);
    } catch {
      setPage((current) => ({ ...current, error: READ_FAILED }));
    } finally {
      if (reads.isLatest('trace', read)) setLoading(false);
    }
  }, [earliest, loading, request, reads]);

  return {
    page,
    loading: loading || (historyOpen && !!page.header && earliest === null && !page.error),
    headerLoading,
    hasEarlier: earliest !== null && earliest > 0,
    loadEarlier,
    retry: () => setReloads((current) => current + 1),
  };
}
