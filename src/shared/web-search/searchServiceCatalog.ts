import { z } from 'zod';
import manifest from './searchServices.json';

/**
 * The web search services RDC-Agent can call, as facts in `searchServices.json`: where each answers, whether it takes
 * a key and in which header, and which HTTP statuses mean its quota is spent. The protocol names the adapter in main
 * that speaks to it. The manifest is checked once when this module loads; a malformed one fails at startup.
 */
const https = z.url({ protocol: /^https$/ });

const ServiceSchema = z.discriminatedUnion('protocol', [
  z
    .object({
      kind: z.literal('exa'),
      label: z.string().min(1),
      protocol: z.literal('exa-mcp'),
      endpoint: https,
      key: z.literal('optional'),
      authHeader: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('parallel'),
      label: z.string().min(1),
      protocol: z.literal('parallel-mcp'),
      endpoint: https,
      key: z.literal('none'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('tavily'),
      label: z.string().min(1),
      protocol: z.literal('tavily'),
      endpoint: https,
      key: z.literal('required'),
      authHeader: z.string().min(1),
      authScheme: z.string().min(1),
      quotaStatuses: z.array(z.number().int()),
    })
    .strict(),
  z
    .object({
      kind: z.literal('brave'),
      label: z.string().min(1),
      protocol: z.literal('brave'),
      endpoint: https,
      key: z.literal('required'),
      authHeader: z.string().min(1),
      quotaStatuses: z.array(z.number().int()),
    })
    .strict(),
  z
    .object({
      kind: z.literal('web-page'),
      label: z.string().min(1),
      protocol: z.literal('web-page'),
      endpoints: z.tuple([https, https]),
      key: z.literal('none'),
    })
    .strict(),
]);

export const WEB_SEARCH_SERVICE_KINDS = ['exa', 'parallel', 'tavily', 'brave', 'web-page'] as const;
export type WebSearchServiceKind = (typeof WEB_SEARCH_SERVICE_KINDS)[number];

const CatalogSchema = z
  .object({
    services: z.array(ServiceSchema).length(WEB_SEARCH_SERVICE_KINDS.length),
    defaults: z.array(z.enum(WEB_SEARCH_SERVICE_KINDS)).min(1),
  })
  .strict()
  .refine(
    (catalog) => WEB_SEARCH_SERVICE_KINDS.every((kind) => catalog.services.some((service) => service.kind === kind)),
    'every service kind is described once',
  );

export type WebSearchService = z.infer<typeof ServiceSchema>;

const catalog = CatalogSchema.parse(manifest);

export function webSearchService<K extends WebSearchServiceKind>(kind: K): Extract<WebSearchService, { kind: K }> {
  return catalog.services.find((service) => service.kind === kind) as Extract<WebSearchService, { kind: K }>;
}

/** The services a new user starts with, in order: the ones that need no key. */
export const DEFAULT_WEB_SEARCH_KINDS: readonly WebSearchServiceKind[] = catalog.defaults;

export const WEB_SEARCH_SERVICES: readonly WebSearchService[] = catalog.services;
