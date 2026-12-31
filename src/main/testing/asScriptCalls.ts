import { toolCallsOf } from '../runtime/nestedToolExchanges';
import type {
  AgentMessage,
  AssistantMessage,
  NestedToolExchange,
  ToolCallContent,
  ToolResultMessage,
} from '../agent-runtime/core/types';

/**
 * The same tool calls and results made by one `tool_script` call, in the shape the executor records: the model's
 * messages carry only the script, and its result carries the nested exchanges.
 */
export function asScriptCalls(messages: readonly AgentMessage[], scriptCallId = 'script'): AgentMessage[] {
  const calls = new Map(messages.flatMap(toolCallsOf).map((call) => [call.id, call]));
  const nestedExchanges: NestedToolExchange[] = messages
    .filter((message): message is ToolResultMessage => message.role === 'toolResult')
    .map((result) => ({
      // A list of results alone (a journal excerpt) still needs a call to pair with each.
      call: calls.get(result.toolCallId) ?? {
        type: 'toolCall',
        id: result.toolCallId,
        name: result.toolName,
        arguments: {},
      },
      result,
    }));
  const assistant = messages.find((message): message is AssistantMessage => message.role === 'assistant');
  const script: ToolCallContent = { type: 'toolCall', id: scriptCallId, name: 'tool_script', arguments: {} };
  return [
    ...messages.filter((message) => message.role === 'user'),
    ...(assistant ? [{ ...assistant, content: [script] }] : []),
    {
      role: 'toolResult',
      toolCallId: scriptCallId,
      toolName: 'tool_script',
      content: [{ type: 'text', text: 'script output' }],
      isError: false,
      timestamp: Math.max(...nestedExchanges.map((exchange) => exchange.result.timestamp)),
      nestedExchanges,
    },
  ];
}
