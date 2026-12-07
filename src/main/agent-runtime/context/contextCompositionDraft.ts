import type { ContextNode } from '@shared/types/contextComposition';

/** A composition row before scaling: `own` is the tokens of the row's own text, excluding its children. */
export interface CompositionDraft extends Omit<ContextNode, 'tokens' | 'children'> {
  own: number;
  /** The row's full text, readable page by page; groups have none. */
  text?: string;
  children?: CompositionDraft[];
}

export interface FinalizedComposition {
  categories: ContextNode[];
  occupiedTokens: number;
  calibrated: boolean;
  texts: ReadonlyMap<string, string>;
}

function flatten(drafts: readonly CompositionDraft[]): CompositionDraft[] {
  return drafts.flatMap((draft) => [draft, ...flatten(draft.children ?? [])]);
}

/**
 * Integer tokens for every draft that occupies the window, scaled so they add up to `target` exactly: each is
 * rounded, and what rounding left over goes to the largest one.
 */
function scaledOwnTokens(occupying: CompositionDraft[], target: number | undefined): Map<CompositionDraft, number> {
  const estimate = occupying.reduce((total, draft) => total + draft.own, 0);
  const factor = target !== undefined && estimate > 0 ? target / estimate : 1;
  const scaled = new Map(occupying.map((draft) => [draft, Math.round(draft.own * factor)]));
  if (target === undefined || estimate === 0) return scaled;
  const largest = occupying.reduce((best, draft) => (draft.own > best.own ? draft : best), occupying[0]!);
  const total = [...scaled.values()].reduce((sum, value) => sum + value, 0);
  scaled.set(largest, Math.max(0, scaled.get(largest)! + target - total));
  return scaled;
}

/** Children of a category or group: the conversation keeps its order in time, everything else is largest first. */
function ordered(nodes: ContextNode[], parent: CompositionDraft): ContextNode[] {
  const chronological = parent.category === 'conversation' && parent.kind !== 'tool-result';
  return chronological ? nodes : [...nodes].sort((left, right) => right.tokens - left.tokens);
}

function toNode(draft: CompositionDraft, own: Map<CompositionDraft, number>): ContextNode {
  const { own: _own, text: _text, children, ...fields } = draft;
  const nodes = children
    ? ordered(
        children.map((child) => toNode(child, own)),
        draft,
      )
    : undefined;
  const tokens = (own.get(draft) ?? draft.own) + (nodes ?? []).reduce((total, node) => total + node.tokens, 0);
  return { ...fields, tokens, ...(nodes ? { children: nodes } : {}) };
}

/**
 * Scales the occupying drafts to the provider's reported input, sums each row's children into it and orders the
 * categories by size, deferred last. Deferred tool schemas were not sent: they keep their estimate and occupy nothing.
 */
export function finalizeComposition(
  categories: readonly CompositionDraft[],
  reportedInputTokens: number | undefined,
): FinalizedComposition {
  const occupying = flatten(categories.filter((draft) => draft.category !== 'deferred_tools'));
  const calibrated = reportedInputTokens !== undefined && reportedInputTokens > 0;
  const own = scaledOwnTokens(occupying, calibrated ? reportedInputTokens : undefined);
  const deferredLast = (node: ContextNode) => (node.category === 'deferred_tools' ? 1 : 0);
  const nodes = categories
    .map((draft) => toNode(draft, own))
    .sort((left, right) => deferredLast(left) - deferredLast(right) || right.tokens - left.tokens);
  const texts = new Map(
    flatten([...categories]).flatMap((draft) => (draft.text !== undefined ? [[draft.id, draft.text] as const] : [])),
  );
  const occupiedTokens = nodes
    .filter((node) => node.category !== 'deferred_tools')
    .reduce((total, node) => total + node.tokens, 0);
  return { categories: nodes, occupiedTokens, calibrated, texts };
}
