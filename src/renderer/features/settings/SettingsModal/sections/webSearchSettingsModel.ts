import { WEB_SEARCH_ENTRY_ID, WEB_SEARCH_MAX_ENTRIES } from '@shared/web-search/webSearchSettings';
import { webSearchService, type WebSearchServiceKind } from '@shared/web-search/searchServiceCatalog';
import type { TranslationKey } from '../../../../i18n';
import type { WebSearchCheckResult } from '@shared/types/electron';
import type { WebSearchServiceEntry } from '@shared/types/settings';

export type WebSearchCheckOutcome = WebSearchCheckResult['outcome'];

/** The words for a check's outcome; a row skipped after a recent failure reads as unreachable. */
export const WEB_SEARCH_OUTCOME_KEYS: Record<WebSearchCheckOutcome, TranslationKey> = {
  answered: 'settings.webSearchCheckAnswered',
  no_results: 'settings.webSearchCheckNoResults',
  no_relevant_results: 'settings.webSearchCheckNoResults',
  key_missing: 'settings.webSearchCheckKeyMissing',
  passed_over: 'settings.webSearchCheckUnavailable',
  rate_limited: 'settings.webSearchCheckRateLimited',
  quota_exhausted: 'settings.webSearchCheckQuotaExhausted',
  key_invalid: 'settings.webSearchCheckKeyInvalid',
  unavailable: 'settings.webSearchCheckUnavailable',
};

/** A check that found the service usable shows quietly; every other outcome is a problem to read. */
export const webSearchOutcomeIsOk = (outcome: WebSearchCheckOutcome): boolean => outcome === 'answered';

export const canAddWebSearchService = (count: number): boolean => count < WEB_SEARCH_MAX_ENTRIES;

export function moveWebSearchService(
  services: readonly WebSearchServiceEntry[],
  index: number,
  offset: -1 | 1,
): WebSearchServiceEntry[] {
  const target = index + offset;
  if (target < 0 || target >= services.length) return [...services];
  const next = [...services];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

/** The service's name, with a number when the list already holds one of that kind: "Tavily", "Tavily 2". */
export function defaultWebSearchLabel(kind: WebSearchServiceKind, services: readonly WebSearchServiceEntry[]): string {
  const base = webSearchService(kind).label;
  const sameKind = services.filter((entry) => entry.kind === kind).length;
  return sameKind === 0 ? base : `${base} ${sameKind + 1}`;
}

/** `<kind>-<short random>`; it names the stored key for as long as the row lives, so it must match the id rule. */
export function newWebSearchEntryId(kind: WebSearchServiceKind, taken: ReadonlySet<string>): string {
  for (;;) {
    const id = `${kind}-${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
    if (WEB_SEARCH_ENTRY_ID.test(id) && !taken.has(id)) return id;
  }
}

export function webSearchSummary(services: readonly WebSearchServiceEntry[]): { total: number; enabled: number } {
  return { total: services.length, enabled: services.filter((entry) => entry.enabled).length };
}
