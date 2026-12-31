/** Calls a call made (tool_script) show under it, not beside it. */

import type { ConversationToolCall } from '@shared/types/conversation';
import type { WorkProcessRow } from './workProcessTypes';

/** The block's calls that are steps of their own: a nested call belongs to the step of the call that made it. */
export function ownStepCalls(calls: readonly ConversationToolCall[]): ConversationToolCall[] {
  const ids = new Set(calls.map((call) => call.id));
  return calls.filter((call) => !call.parentToolCallId || !ids.has(call.parentToolCallId));
}

export function withNestedRows(
  row: WorkProcessRow | null,
  calls: readonly ConversationToolCall[],
  createRow: (call: ConversationToolCall) => WorkProcessRow | null,
): WorkProcessRow | null {
  if (row?.type !== 'tool') return row;
  const nestedRows = calls
    .filter((call) => call.parentToolCallId === row.id)
    .flatMap((call) => {
      const child = createRow(call);
      return child?.type === 'tool' ? [child] : [];
    });
  return nestedRows.length ? { ...row, nestedRows } : row;
}
