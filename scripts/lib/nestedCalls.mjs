/**
 * The calls a tool made through the executor while it ran (tool_script), which a turn records on that tool's result
 * message and the model never reads (`nestedExchanges`).
 */
export const nestedExchangesOf = (messages) =>
  messages.flatMap((message) =>
    message.role === 'toolResult'
      ? (message.nestedExchanges ?? []).map(({ call, result }) => ({ parentCallId: message.toolCallId, call, result }))
      : [],
  );
