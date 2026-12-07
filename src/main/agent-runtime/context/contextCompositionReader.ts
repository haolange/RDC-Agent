import { rootScopeId } from '@shared/utils/executionScope';
import { CONTEXT_NODE_TEXT_PAGE_CHARS } from '@shared/types/contextComposition';
import { TokenizerService } from '../core/TokenizerService';
import { requestSnapshotStore } from '../prompt/RequestSnapshotStore';
import { sessionContextStore } from '../../sessions/store/sessionStores';
import { composeSnapshot } from './contextCompositionSnapshot';
import type { ComposedContext } from './contextComposition';
import type { RequestEnvelopeSnapshot } from '@shared/types/rdcRuntime';
import type { ContextComposition, ContextNodeTextPage, ContextRequestRef } from '@shared/types/contextComposition';

const tokenizer = new TokenizerService();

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

function compose(snapshot: RequestEnvelopeSnapshot): ComposedContext {
  return composeSnapshot(snapshot, (text) => tokenizer.countTokens(text, snapshot.route.modelId));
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
  const snapshot = requestSnapshotStore.get(resolved.ref.scopeId, resolved.ref.turnKey, resolved.ref.requestId);
  if (!snapshot) return null;
  const key = cacheKey(resolved.ref);
  const cached = cache.get(key);
  // A request read before it completed was composed from estimates; once completed it is scaled to the provider.
  const calibrationPending = cached && !cached.calibrated && snapshot.usage?.inputTokens !== undefined;
  const composition = remember(key, cached && !calibrationPending ? cached : compose(snapshot));
  const agentSegment = snapshot.promptPlan.segments.find((segment) => segment.kind === 'agent-profile');
  return {
    request: resolved.ref,
    createdAt: snapshot.createdAt,
    agentId: resolved.agentId ?? agentSegment?.id.replace(/^agent:/u, '') ?? null,
    providerId: snapshot.route.providerId,
    modelId: snapshot.route.modelId,
    occupiedTokens: composition.occupiedTokens,
    promptBudgetTokens: snapshot.requestPlan.contextBudgetTokens || null,
    contextWindowTokens: snapshot.requestPlan.contextWindowTokens || null,
    calibrated: composition.calibrated,
    delegates: snapshot.composition.delegates,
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
  const snapshot = cached ? null : requestSnapshotStore.get(request.scopeId, request.turnKey, request.requestId);
  const composition = cached ?? (snapshot ? remember(key, compose(snapshot)) : null);
  const text = composition?.texts.get(nodeId);
  if (text === undefined) return null;
  const start = Math.min(Math.max(0, offset), text.length);
  return { text: text.slice(start, start + CONTEXT_NODE_TEXT_PAGE_CHARS), offset: start, total: text.length };
}
