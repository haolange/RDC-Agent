/**
 * RequestTail — host facts for the next provider request, appended as its last message. The message stays where it
 * was sent, so every later request extends the previous one.
 */

import type { RuntimePermissionState } from '@shared/types/runtimePermission';

/** The tail's parts in order, without the empty ones; undefined when nothing remains. */
export function composeRequestTail(parts: ReadonlyArray<string | undefined>): string | undefined {
  return parts.filter((part): part is string => Boolean(part)).join('\n\n') || undefined;
}

/** The request budget near the turn's limit: what the remaining requests can still do. */
export function turnBudgetInstruction(remainingTurns: number, maxTurns: number): string | undefined {
  return remainingTurns <= 5
    ? [
        `<runtime_turn_budget remaining="${remainingTurns}" limit="${maxTurns}">`,
        remainingTurns === 1
          ? 'This is the final, text-only provider request in this turn. No tools are offered. Give the canonical final answer now, accurately marking unfinished work and unresolved evidence; do not claim structured completion unless it was already recorded.'
          : remainingTurns === 2
            ? 'This is the last request with tools. Settle open Tasks and call turn_complete now if a structured declaration is required; the next and final request is text-only. Preserve a truthful checkpoint and all approval, identity, state-restoration, and completion gates. Do not invent missing evidence.'
            : 'The turn is near its request limit. Prioritize settling open Tasks, preserving a truthful checkpoint when available, and producing an honest final answer before the limit. Keep all approval, identity, state-restoration, and completion gates intact; do not invent missing evidence.',
        '</runtime_turn_budget>',
      ].join('\n')
    : undefined;
}

const TOOL_BUDGET_NOTICE_CALLS = 5;

/** The tool-call budget near its limit, so findings are saved while a call for it is left. */
export function toolBudgetInstruction(remaining: number, limit: number): string | undefined {
  return remaining <= TOOL_BUDGET_NOTICE_CALLS
    ? [
        `<runtime_tool_budget remaining="${remaining}" limit="${limit}">`,
        remaining > 0
          ? 'Few tool calls are left. Save findings that exist only in this conversation before reading anything else. turn_complete, where offered, is not charged.'
          : 'Every tool call is used. Give the result now and mark what is unfinished. turn_complete, where offered, is not charged.',
        '</runtime_tool_budget>',
      ].join('\n')
    : undefined;
}

/**
 * The live permission mode, said once at a run's first request and again whenever the user switches it. It rides in
 * the tail rather than the system prompt, so a switch appends to the history instead of rewriting what was sent.
 */
export function runtimePermissionTail(state: RuntimePermissionState): string {
  return [
    `<runtime_permission mode="${state.mode}" revision="${state.revision}">`,
    'The host applies this mode at each future tool admission. Frozen constraints and hard denies remain in force. Already admitted operations continue under their original authorization.',
    '</runtime_permission>',
  ].join('\n');
}
