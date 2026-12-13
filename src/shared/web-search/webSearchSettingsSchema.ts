import { z } from 'zod';
import { WEB_SEARCH_SERVICE_KINDS } from './searchServiceCatalog';
import { WEB_SEARCH_ENTRY_ID, WEB_SEARCH_MAX_ENTRIES } from './webSearchSettings';
import type { WebSearchSettings } from '../types/settings';

/** The web search list as the settings file and a settings patch carry it: distinct row ids, at least one row. */
export const WebSearchSettingsSchema: z.ZodType<WebSearchSettings> = z
  .object({
    services: z
      .array(
        z
          .object({
            id: z.string().regex(WEB_SEARCH_ENTRY_ID),
            kind: z.enum(WEB_SEARCH_SERVICE_KINDS),
            label: z.string().trim().min(1).max(80),
            enabled: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(WEB_SEARCH_MAX_ENTRIES)
      .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, 'row ids are distinct'),
  })
  .strict();
