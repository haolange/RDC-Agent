export const PROVIDER_TURN_BUDGET_PAUSE_WINDOW = 5;

export type TurnBudgetEvidence =
  | { kind: 'provider-turns'; remaining: number; limit: number }
  | { kind: 'tool-calls'; consumed: number; limit: number };

/** Checks whether host-observed budget evidence proves a pause-worthy turn or tool limit. */
export function isValidBudgetPauseEvidence(budget: TurnBudgetEvidence | undefined): boolean {
  if (!budget) return false;
  return budget.kind === 'provider-turns'
    ? Number.isFinite(budget.limit) &&
        budget.remaining >= 1 &&
        budget.remaining <= PROVIDER_TURN_BUDGET_PAUSE_WINDOW &&
        budget.remaining <= budget.limit
    : budget.limit < Number.MAX_SAFE_INTEGER && budget.consumed >= budget.limit;
}
