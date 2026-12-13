import { DEFAULT_WEB_SEARCH_KINDS, webSearchService } from './searchServiceCatalog';
import type { WebSearchServiceEntry, WebSearchSettings } from '../types/settings';

/** A row id: lowercase letters, digits and dashes, so it can name a stored key as is. */
export const WEB_SEARCH_ENTRY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const WEB_SEARCH_MAX_ENTRIES = 16;

/** The list a user who never edited it searches with: the keyless services, each under its kind as id. */
export function defaultWebSearchServices(): WebSearchServiceEntry[] {
  return DEFAULT_WEB_SEARCH_KINDS.map((kind) => ({
    id: kind,
    kind,
    label: webSearchService(kind).label,
    enabled: true,
  }));
}

export function effectiveWebSearchServices(settings: WebSearchSettings | undefined): WebSearchServiceEntry[] {
  return settings ? settings.services : defaultWebSearchServices();
}

/** Where the key of one row is stored; removing the row removes this key. */
export function webSearchSecretRef(entryId: string): string {
  return `web-search:${entryId}:api-key`;
}
