import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { effectiveWebSearchServices } from '@shared/web-search/webSearchSettings';
import { useI18n } from '../../../../i18n';
import { errorDetails, humanizeError } from '../../../../i18n/humanizeError';
import { formatDiagnostics } from '../../../../patterns/CopyDiagnostics';
import { checkWebSearchService, listWebSearchKeyIds, saveWebSearchKey } from '../../../../platform/webSearchSettings';
import { useAppSettingsStore } from '../../../../stores/appSettingsStore';
import {
  defaultWebSearchLabel,
  moveWebSearchService,
  newWebSearchEntryId,
  webSearchSummary,
  type WebSearchCheckOutcome,
} from './webSearchSettingsModel';
import type { WebSearchServiceKind } from '@shared/web-search/searchServiceCatalog';
import type { WebSearchServiceEntry } from '@shared/types/settings';

/** A failure as a person reads it, with the technical facts kept for "copy details". */
export interface WebSearchFailure {
  sentence: string;
  detail: string;
}

export type WebSearchRowCheck =
  | { state: 'checking' }
  | { state: 'done'; outcome: WebSearchCheckOutcome; detail: string }
  | { state: 'failed'; failure: WebSearchFailure };

const currentServices = (): WebSearchServiceEntry[] =>
  effectiveWebSearchServices(useAppSettingsStore.getState().settings.tooling.webSearch);

/** Writes the whole list; a list nobody edited before is first the default rows, so the first edit saves those too. */
async function commitServices(build: (current: WebSearchServiceEntry[]) => WebSearchServiceEntry[]): Promise<void> {
  const services = build(currentServices());
  await useAppSettingsStore.getState().patchSettings([{ op: 'tooling', value: { webSearch: { services } } }]);
}

/**
 * The web search list as the settings page edits it: every change saves the whole list at once, keys go to secret
 * storage under the row id, and a check's late answer is dropped once its row is gone or the page has closed.
 */
export function useWebSearchSettings() {
  const { t } = useI18n();
  const storedSettings = useAppSettingsStore((state) => state.settings.tooling.webSearch);
  const services = useMemo(() => effectiveWebSearchServices(storedSettings), [storedSettings]);
  const [keyIds, setKeyIds] = useState<ReadonlySet<string> | null>(null);
  const [checks, setChecks] = useState<Readonly<Record<string, WebSearchRowCheck>>>({});
  const [rowFailures, setRowFailures] = useState<Readonly<Record<string, WebSearchFailure>>>({});
  const [listFailure, setListFailure] = useState<WebSearchFailure | null>(null);
  const alive = useRef(true);
  const running = useRef(new Map<string, symbol>());
  const keysRequested = useRef(false);

  useEffect(() => {
    alive.current = true;
    const live = running.current;
    return () => {
      alive.current = false;
      live.clear();
    };
  }, []);

  const failureOf = useCallback(
    (error: unknown): WebSearchFailure => ({
      sentence: humanizeError(error, t),
      detail: formatDiagnostics(errorDetails(error)),
    }),
    [t],
  );

  /** Stored-key marks load when the section first opens, so closed sections ask the main process for nothing. */
  const loadKeys = useCallback(() => {
    if (keysRequested.current) return;
    keysRequested.current = true;
    listWebSearchKeyIds()
      .then((ids) => {
        if (alive.current) setKeyIds(new Set(ids));
      })
      .catch((error: unknown) => {
        keysRequested.current = false;
        if (alive.current) setListFailure(failureOf(error));
      });
  }, [failureOf]);

  const edit = useCallback(
    async (build: (current: WebSearchServiceEntry[]) => WebSearchServiceEntry[]): Promise<boolean> => {
      setListFailure(null);
      try {
        await commitServices(build);
        return true;
      } catch (error) {
        if (alive.current) setListFailure(failureOf(error));
        return false;
      }
    },
    [failureOf],
  );

  const mark = useCallback((id: string, hasKey: boolean) => {
    setKeyIds((current) => {
      const next = new Set(current);
      if (hasKey) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  /** Stores or clears a row's key; the failure goes to the caller's dialog. */
  const setKey = useCallback(
    async (id: string, key: string | null) => {
      const { hasKey } = await saveWebSearchKey(id, key);
      if (alive.current) mark(id, hasKey);
    },
    [mark],
  );

  const forget = useCallback((id: string) => {
    running.current.delete(id);
    const without = <T>(record: Readonly<Record<string, T>>) =>
      Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
    setChecks(without);
    setRowFailures(without);
    setKeyIds((current) => (current ? new Set([...current].filter((key) => key !== id)) : current));
  }, []);

  return {
    services,
    summary: webSearchSummary(services),
    keyIds,
    checks,
    rowFailures,
    listFailure,
    loadKeys,
    setEnabled: (id: string, enabled: boolean) =>
      edit((list) => list.map((entry) => (entry.id === id ? { ...entry, enabled } : entry))),
    move: (index: number, offset: -1 | 1) => edit((list) => moveWebSearchService(list, index, offset)),
    rename: (id: string, label: string) =>
      edit((list) => list.map((entry) => (entry.id === id ? { ...entry, label } : entry))),
    remove: async (id: string) => {
      if (await edit((list) => list.filter((entry) => entry.id !== id))) forget(id);
    },
    add: async (kind: WebSearchServiceKind, label: string, key: string | null) => {
      const id = newWebSearchEntryId(kind, new Set(currentServices().map((entry) => entry.id)));
      if (!(await edit((list) => [...list, { id, kind, label, enabled: true }]))) return;
      if (!key) return;
      try {
        await setKey(id, key);
      } catch (error) {
        if (alive.current) setRowFailures((current) => ({ ...current, [id]: failureOf(error) }));
      }
    },
    setKey,
    clearKey: async (id: string) => {
      setRowFailures((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
      try {
        await setKey(id, null);
      } catch (error) {
        if (alive.current) setRowFailures((current) => ({ ...current, [id]: failureOf(error) }));
      }
    },
    defaultLabel: (kind: WebSearchServiceKind) => defaultWebSearchLabel(kind, services),
    check: async (id: string) => {
      if (running.current.has(id)) return;
      const token = Symbol(id);
      running.current.set(id, token);
      setChecks((current) => ({ ...current, [id]: { state: 'checking' } }));
      let result: WebSearchRowCheck;
      try {
        const answer = await checkWebSearchService(id);
        result = { state: 'done', outcome: answer.outcome, detail: answer.detail ?? '' };
      } catch (error) {
        result = { state: 'failed', failure: failureOf(error) };
      }
      if (running.current.get(id) !== token) return;
      running.current.delete(id);
      if (alive.current) setChecks((current) => ({ ...current, [id]: result }));
    },
  };
}
