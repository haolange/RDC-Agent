import { AppError } from '@shared/errors/appError';
import { policyBudgetChain, registerPolicyBudgetObserver } from './DelegationBudget';
import type { TaskRegistry } from '../tasks';
import type { PolicyBudgetState } from './TurnCoordinator';

interface RootBindingState {
  rootBudgetId: string;
  observers: Map<string, () => void>;
}

const bindings = new WeakMap<PolicyBudgetState, RootBindingState>();
const bindingQueues = new WeakMap<PolicyBudgetState, Promise<void>>();

/** Stable for every child ledger derived from one root policy budget. */
const issuedRootIds = new Set<string>();
const rootIdByLedger = new WeakMap<PolicyBudgetState, string>();

/**
 * The durable root a turn's ledger charges, named by when the turn started. Two turns that start in the same
 * millisecond get distinct roots, since a continued Task is charged to its own turn's root.
 */
export function taskRootBudgetId(policyBudget: PolicyBudgetState): string {
  const known = rootIdByLedger.get(policyBudget);
  if (known) return known;
  const base = `policy:${policyBudget.wallStartedAt}`;
  let id = base;
  for (let n = 2; issuedRootIds.has(id); n += 1) id = `${base}-${n}`;
  issuedRootIds.add(id);
  rootIdByLedger.set(policyBudget, id);
  return id;
}

/** Observation never implicitly binds a fresh ledger or changes durable accounting. */
export function getBoundTaskRootBudgetId(policyBudget: PolicyBudgetState): string | undefined {
  const root = policyBudgetChain(policyBudget).at(-1) ?? policyBudget;
  return bindings.get(root)?.rootBudgetId;
}

export async function bindTaskRootBudget(
  registry: TaskRegistry,
  ownerSessionId: string,
  policyBudget: PolicyBudgetState,
  existingRootBudgetId?: string,
): Promise<string> {
  const rootPolicyBudget = policyBudgetChain(policyBudget).at(-1) ?? policyBudget;
  return withBindingLock(rootPolicyBudget, async () =>
    bindRootBudgetLocked(registry, ownerSessionId, rootPolicyBudget, existingRootBudgetId),
  );
}

async function bindRootBudgetLocked(
  registry: TaskRegistry,
  ownerSessionId: string,
  rootPolicyBudget: PolicyBudgetState,
  existingRootBudgetId?: string,
): Promise<string> {
  const state = bindings.get(rootPolicyBudget);
  const id = existingRootBudgetId ?? state?.rootBudgetId ?? taskRootBudgetId(rootPolicyBudget);
  if (state && state.rootBudgetId !== id) {
    throw new AppError(
      'TASK_ROOT_BUDGET_REBIND_DENIED',
      'this turn is bound to a different durable root; continue the Task in a new turn and bind its existing root before other Task work.',
    );
  }
  const durable = await registry.getRootBudget(id);
  const observers = state?.observers ?? new Map<string, () => void>();
  const alreadyBound = observers.has(ownerSessionId);
  if (durable) {
    // A fresh in-memory ledger after restart/continuation contains only new
    // reservations. Merge them once; repeated binds of the same live ledger
    // must not charge those reservations again.
    if (!alreadyBound) {
      rootPolicyBudget.toolCalls += durable.toolCalls;
      rootPolicyBudget.subagents += durable.subagents;
    } else {
      rootPolicyBudget.toolCalls = Math.max(rootPolicyBudget.toolCalls, durable.toolCalls);
      rootPolicyBudget.subagents = Math.max(rootPolicyBudget.subagents, durable.subagents);
    }
    rootPolicyBudget.maxToolCalls = Math.min(rootPolicyBudget.maxToolCalls, durable.maxToolCalls);
    rootPolicyBudget.maxSubagents = Math.min(rootPolicyBudget.maxSubagents, durable.maxSubagents);
    rootPolicyBudget.maxChildDepth = Math.min(rootPolicyBudget.maxChildDepth, durable.maxChildDepth);
    rootPolicyBudget.wallStartedAt = Math.min(rootPolicyBudget.wallStartedAt, durable.startedAt);
    rootPolicyBudget.maxWallTimeMs = Math.min(
      rootPolicyBudget.maxWallTimeMs,
      Math.max(0, durable.deadlineAt - rootPolicyBudget.wallStartedAt),
    );
  }
  const persist = (snapshot: PolicyBudgetState) =>
    registry
      .updateRootBudget(id, {
        toolCalls: snapshot.toolCalls,
        subagents: snapshot.subagents,
        maxToolCalls: snapshot.maxToolCalls,
        maxSubagents: snapshot.maxSubagents,
        maxChildDepth: snapshot.maxChildDepth,
        deadlineAt: snapshot.wallStartedAt + snapshot.maxWallTimeMs,
        startedAt: snapshot.wallStartedAt,
      })
      .then(() => undefined);
  await persist(rootPolicyBudget);
  if (!alreadyBound) observers.set(ownerSessionId, registerPolicyBudgetObserver(rootPolicyBudget, persist));
  bindings.set(rootPolicyBudget, { rootBudgetId: id, observers });
  return id;
}

async function withBindingLock<T>(budget: PolicyBudgetState, action: () => Promise<T>): Promise<T> {
  const previous = bindingQueues.get(budget) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  bindingQueues.set(budget, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (bindingQueues.get(budget) === tail) bindingQueues.delete(budget);
  }
}
