/**
 * Same-turn tool dispatch: consecutive concurrency-safe groups run in parallel; unsafe calls are exclusive. Budget is
 * reserved atomically before a group starts. Every call of one message was written before any result existed, so a
 * later call can depend on an earlier one only through what that call changed. A failure therefore holds back only
 * the later calls that change state, and only when the failed call itself may have changed state; read-only calls
 * still run. A turn-ending result, an exhausted budget or an abort stops every later call. Abort joins with
 * allSettled.
 */

import { partitionConsecutiveSafeGroups } from './toolConcurrency';

export interface ConcurrentDispatchReservation {
  ok: true;
}

export interface ConcurrentDispatchReservationFailure {
  ok: false;
  limit: string;
  /** The refusal as the model reads it: the limit, what is left and what to do. */
  reason: string;
}

export type ConcurrentDispatchReserveResult = ConcurrentDispatchReservation | ConcurrentDispatchReservationFailure;

export interface ConcurrentToolSchedulerInput<TCall, TResult> {
  calls: readonly TCall[];
  isSafe: (call: TCall, index: number) => boolean;
  reserve: (group: readonly TCall[]) => ConcurrentDispatchReserveResult;
  executeOne: (call: TCall, index: number) => Promise<TResult>;
  createBudgetFailure: (call: TCall, index: number, refusal: ConcurrentDispatchReservationFailure) => TResult;
  createNotStarted: (call: TCall, index: number, reason: string) => TResult;
  /** A failed result whose call may have changed state; later state-changing calls are then held back. */
  blocksLaterCalls?: (call: TCall, index: number, result: TResult) => boolean;
  /** A call that changes nothing, so it runs even after a blocking failure. */
  runsAfterFailure?: (call: TCall, index: number) => boolean;
  /** How the reason of a held-back call names the failed one. */
  label?: (call: TCall, index: number) => string;
  shouldStopAfterResult?: (result: TResult) => boolean;
  signal?: AbortSignal;
}

export async function executeConcurrentToolGroups<TCall, TResult>(
  input: ConcurrentToolSchedulerInput<TCall, TResult>,
): Promise<TResult[]> {
  const results: Array<TResult | undefined> = new Array(input.calls.length);
  const groups = partitionConsecutiveSafeGroups(input.calls.map((call, index) => input.isSafe(call, index)));
  const label = (index: number) => input.label?.(input.calls[index], index) ?? `call ${index + 1}`;
  let blockedBy: string | null = null;
  let stopReason: string | null = null;

  const fill = (indexes: readonly number[], factory: (call: TCall, index: number) => TResult) => {
    for (const index of indexes) {
      if (results[index] === undefined) results[index] = factory(input.calls[index], index);
    }
  };

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const indexes = groups[groupIndex].callIndexes;
    if (input.signal?.aborted) {
      fill(
        groups.slice(groupIndex).flatMap((group) => group.callIndexes),
        (call, index) => input.createNotStarted(call, index, 'aborted before dispatch'),
      );
      break;
    }
    if (stopReason !== null) {
      const reason = stopReason;
      fill(indexes, (call, index) => input.createNotStarted(call, index, reason));
      continue;
    }
    const runnable = blockedBy
      ? indexes.filter((index) => input.runsAfterFailure?.(input.calls[index], index) === true)
      : indexes;
    if (blockedBy) {
      const reason =
        `${blockedBy} failed after it started and may have changed state; nothing from this call was checked ` +
        'or applied, so send it again once that failure is handled';
      fill(
        indexes.filter((index) => !runnable.includes(index)),
        (call, index) => input.createNotStarted(call, index, reason),
      );
    }
    if (runnable.length === 0) continue;

    const reservation = input.reserve(runnable.map((index) => input.calls[index]));
    if (!reservation.ok) {
      fill(runnable, (call, index) => input.createBudgetFailure(call, index, reservation));
      stopReason = `policy limit ${reservation.limit} reached`;
      continue;
    }

    const settled = await Promise.allSettled(runnable.map((index) => input.executeOne(input.calls[index], index)));
    for (const [offset, entry] of settled.entries()) {
      const index = runnable[offset];
      if (entry.status === 'fulfilled') {
        results[index] = entry.value;
        if (input.shouldStopAfterResult?.(entry.value)) stopReason = 'turn completed after tool';
        if (input.blocksLaterCalls?.(input.calls[index], index, entry.value)) blockedBy ??= label(index);
      } else {
        const message = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
        results[index] = input.createNotStarted(input.calls[index], index, message);
        blockedBy ??= label(index);
      }
    }
  }

  return results.map((result, index) => result ?? input.createNotStarted(input.calls[index], index, 'missing result'));
}
