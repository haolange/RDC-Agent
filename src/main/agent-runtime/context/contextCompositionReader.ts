import { z } from 'zod';
import { rootScopeId } from '@shared/utils/executionScope';
import { CONTEXT_NODE_TEXT_PAGE_CHARS } from '@shared/types/contextComposition';
import { requestSnapshotStore, type StoredRequest } from '../prompt/RequestSnapshotStore';
import { PromptSegmentsSchema } from '../prompt/requestSnapshotSchema';
import { sessionContextStore } from '../../sessions/store/sessionStores';
import { composeRequest } from './contextCompositionPieces';
import type { ComposedContext } from './contextComposition';
import type { ContextComposition, ContextNodeTextPage, ContextRequestRef } from '@shared/types/contextComposition';

/** The two numbers of the frozen RequestPlan the report shows. */
const BudgetSchema = z.object({ contextBudgetTokens: z.number(), contextWindowTokens: z.number() });
const PartValueSchema = z.unknown();
const ToolsPartSchema = z.array(z.unknown());

/** Reading a node page by page composes the request once; the last few compositions stay in memory. */
const CACHE_LIMIT = 4;
const cache = new Map<string, ComposedContext>();

const cacheKey = (ref: ContextRequestRef): string => `${ref.scopeId}\n${ref.turnKey}\n${ref.requestId}`;

/** The session's latest own request the ledger recorded, or the given one when it belongs to the session. */
function resolveRequest(sessionId: string, request: ContextRequestRef | undefined) {
  const lines = sessionContextStore.readUsageLedger(sessionId);
  if (request) {
    if (rootScopeId(request.scopeId) !== sessionId) return null;
    const line = lines.find((entry) => entry.request?.requestId === request.requestId);
    return { ref: request, agentId: line?.agentId ?? null };
  }
  const latest = lines.filter((line) => line.scope === 'turn' && line.scopeId === sessionId && line.request).at(-1);
  return latest?.request ? { ref: { scopeId: latest.scopeId, ...latest.request }, agentId: latest.agentId } : null;
}

function remember(key: string, composition: ComposedContext): ComposedContext {
  cache.delete(key);
  cache.set(key, composition);
  for (const oldest of cache.keys()) {
    if (cache.size <= CACHE_LIMIT) break;
    cache.delete(oldest);
  }
  return composition;
}

/** Composes a stored request; a message whose piece is kept by an earlier composition is not read again. */
function compose(
  stored: StoredRequest,
  segments = stored.part(stored.manifest.promptPlan.segments, PromptSegmentsSchema),
): ComposedContext {
  const { manifest } = stored;
  const reported = manifest.usage && !manifest.usage.estimated ? manifest.usage.inputTokens : undefined;
  return composeRequest({
    id: manifest.id,
    modelId: manifest.route.modelId,
    segments,
    tools: stored.part(manifest.tools, ToolsPartSchema),
    messages: manifest.messages.map((hash) => ({ hash, read: () => stored.part(hash, PartValueSchema) })),
    facts: manifest.composition,
    ...(reported !== undefined ? { reportedInputTokens: reported } : {}),
  });
}

/**
 * What one of the session's requests carried, item by item: by default its latest own request. A request of another
 * session, or one whose snapshot is gone, has no composition.
 */
export function readContextComposition(
  sessionId: string,
  request: ContextRequestRef | undefined,
): ContextComposition | null {
  const resolved = resolveRequest(sessionId, request);
  if (!resolved) return null;
  const stored = requestSnapshotStore.read(resolved.ref.scopeId, resolved.ref.turnKey, resolved.ref.requestId);
  if (!stored) return null;
  const { manifest } = stored;
  const key = cacheKey(resolved.ref);
  const cached = cache.get(key);
  // A request read before it completed was composed from estimates; once completed it is scaled to the provider.
  const calibrationPending = cached && !cached.calibrated && manifest.usage?.inputTokens !== undefined;
  const segments = stored.part(manifest.promptPlan.segments, PromptSegmentsSchema);
  const composition = remember(key, cached && !calibrationPending ? cached : compose(stored, segments));
  const agentSegment = segments.find((segment) => segment.kind === 'agent-profile');
  const budget = stored.part(manifest.requestPlan, BudgetSchema);
  return {
    request: resolved.ref,
    createdAt: manifest.createdAt,
    agentId: resolved.agentId ?? agentSegment?.id.replace(/^agent:/u, '') ?? null,
    providerId: manifest.route.providerId,
    modelId: manifest.route.modelId,
    occupiedTokens: composition.occupiedTokens,
    promptBudgetTokens: budget.contextBudgetTokens || null,
    contextWindowTokens: budget.contextWindowTokens || null,
    calibrated: composition.calibrated,
    delegates: manifest.composition.delegates,
    categories: composition.categories,
  };
}

/** One page of a composition node's full text; null when the request or the node is not the session's. */
export function readContextNodeText(
  sessionId: string,
  request: ContextRequestRef,
  nodeId: string,
  offset: number,
): ContextNodeTextPage | null {
  if (rootScopeId(request.scopeId) !== sessionId) return null;
  const key = cacheKey(request);
  const cached = cache.get(key);
  const stored = cached ? null : requestSnapshotStore.read(request.scopeId, request.turnKey, request.requestId);
  const composition = cached ?? (stored ? remember(key, compose(stored)) : null);
  const text = composition?.texts.get(nodeId);
  if (text === undefined) return null;
  const start = Math.min(Math.max(0, offset), text.length);
  return { text: text.slice(start, start + CONTEXT_NODE_TEXT_PAGE_CHARS), offset: start, total: text.length };
}

/** Forgets the compositions read so far, when the stored requests they came from were cleared. */
export function forgetContextCompositions(): void {
  cache.clear();
}
