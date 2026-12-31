/**
 * A tool that calls tools (tool_script) records every nested call and its result on its own result message, outside
 * what the model reads. A host check that walks a turn's or journal's tool calls or results reads them through these,
 * so a nested call counts exactly like one the model made itself.
 */

import type { AgentMessage, ToolCallContent, ToolResultMessage } from '../agent-runtime/core/types';

const isToolResult = (message: AgentMessage): message is ToolResultMessage => message.role === 'toolResult';

/** A tool result as the model reads it: what the call itself returned, without the calls made inside it. */
export function withoutNestedExchanges(result: ToolResultMessage): ToolResultMessage {
  if (!result.nestedExchanges) return result;
  const { nestedExchanges: _recorded, ...seen } = result;
  return seen as ToolResultMessage;
}

/** The tool results a message records: those of the calls made inside it first, then its own. */
export function toolResultsOf(message: AgentMessage): ToolResultMessage[] {
  if (!isToolResult(message)) return [];
  return [...(message.nestedExchanges ?? []).map((exchange) => exchange.result), message];
}

/** The tool calls a message records: an assistant message's own, or those made inside a tool's result. */
export function toolCallsOf(message: AgentMessage): ToolCallContent[] {
  if (isToolResult(message)) return (message.nestedExchanges ?? []).map((exchange) => exchange.call);
  if (message.role !== 'assistant' || !('content' in message) || !Array.isArray(message.content)) return [];
  return (message.content as ReadonlyArray<{ type: string }>).filter(
    (block): block is ToolCallContent => block.type === 'toolCall',
  );
}
