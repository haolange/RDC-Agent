/**
 * RequestTail — the request-local tail: host facts that ride as the last message of one provider request, after the
 * stored conversation, so the cached prefix stays intact and none of it enters the history.
 */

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
