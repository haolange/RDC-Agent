import { isSubagentScopeId } from '@shared/utils/executionScope';

/** The turn of the root session a child execution's provider calls count toward. */
export interface UsageTurnRef {
  runId: string | null;
  turnId: string;
}

const turnsByChildScope = new Map<string, UsageTurnRef>();

/** Where a child execution was started from, as its runner knows it. */
export interface UsageTurnOrigin {
  parentSessionId?: string | null;
  parentTurn?: UsageTurnRef | null;
  /** A background child outlives the turn that started it and counts toward none. */
  detached?: boolean;
}

/**
 * Binds a child scope to the root turn it works for, for as long as it runs: the turn that delegated to it, or the
 * turn its delegating child works for. A detached child names no turn and stays unbound. Returns the unbind.
 */
export function bindUsageTurn(childScopeId: string, origin: UsageTurnOrigin): () => void {
  const { parentSessionId, parentTurn, detached } = origin;
  const turn = detached
    ? undefined
    : parentSessionId && isSubagentScopeId(parentSessionId)
      ? turnsByChildScope.get(parentSessionId)
      : parentTurn && { runId: parentTurn.runId, turnId: parentTurn.turnId };
  if (!turn) return () => undefined;
  turnsByChildScope.set(childScopeId, turn);
  return () => {
    turnsByChildScope.delete(childScopeId);
  };
}

/** The root turn a running child scope works for; null for a detached child. */
export function usageTurnOf(childScopeId: string): UsageTurnRef | null {
  return turnsByChildScope.get(childScopeId) ?? null;
}
