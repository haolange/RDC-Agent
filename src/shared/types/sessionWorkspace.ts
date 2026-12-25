import { z } from 'zod';
import { CONTEXT_CATEGORY_IDS } from './session';

const key = z.string().min(1).max(4096);
const page = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('overview'), key }),
  z.strictObject({ kind: z.literal('turns'), key, origin: key.nullable() }),
  z.strictObject({
    kind: z.literal('composition'),
    key,
    origin: key.nullable(),
    focus: z.enum(CONTEXT_CATEGORY_IDS).nullable(),
    request: z.strictObject({ scopeId: key, turnKey: key, requestId: key }).nullable(),
  }),
]);
const tab = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('context'), pages: z.array(page).min(1).max(4) }),
  z.strictObject({ kind: z.literal('document'), path: key }),
  z.strictObject({
    kind: z.literal('record'),
    artifactId: key,
    contentHash: key,
    title: z.string().max(4096),
    page: z.enum(['visual', 'review']),
  }),
  z.strictObject({ kind: z.literal('surface'), link: key, title: key.optional() }),
]);
export type WorkspaceTab = z.infer<typeof tab>;
export function workspaceKey(tab: WorkspaceTab) {
  switch (tab.kind) {
    case 'context':
      return 'context';
    case 'record':
      return JSON.stringify([tab.kind, tab.artifactId, tab.contentHash]);
    case 'document':
      return JSON.stringify([tab.kind, tab.path]);
    case 'surface':
      return JSON.stringify([tab.kind, tab.link]);
  }
}
export const sessionWorkspaceSchema = z
  .strictObject({
    tabs: z.array(tab).max(64),
    active: z.string().max(16384),
    draft: z.string().max(524288),
    steering: z.string().max(16000),
    views: z.record(z.string().max(16384), z.union([z.boolean(), z.number().finite(), z.string().max(4096)])),
  })
  .refine(({ tabs, active, views }) => {
    if (
      Object.keys(views).length > 1500 ||
      (views.rail !== undefined &&
        !z.enum(['tasks', 'artifacts', 'outputs', 'context', 'capture', 'steering']).safeParse(views.rail).success)
    )
      return false;
    const keys = new Set(['chat', ...tabs.map(workspaceKey)]);
    return (
      keys.size === tabs.length + 1 &&
      keys.has(active) &&
      tabs.every((t) => t.kind !== 'context' || t.pages[0]?.kind === 'overview')
    );
  });
export type SessionWorkspace = z.infer<typeof sessionWorkspaceSchema>;
