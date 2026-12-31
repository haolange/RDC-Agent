import { toolResultToSharedResult } from '../agent-runtime/AgentEventBridge';
import { upsertRuntimeToolCall } from '../agent-runtime/workTrace/ConversationWorkTrace';
import { toolResultsOf } from '../runtime/nestedToolExchanges';
import { buildConversationToolCompletion } from './ConversationToolCompletion';
import type { Message } from '../agent-runtime/core/types';
import type { ConversationWorkTrace } from '@shared/types/conversation';

/** Complete only existing tool rows from the owning turn's canonical terminal context. */
export function reconcileTerminalToolReceipts(
  trace: ConversationWorkTrace | null | undefined,
  messages: Message[],
  turnStartedAt: number,
): ConversationWorkTrace | null | undefined {
  if (!Number.isFinite(turnStartedAt)) return trace;
  let next = trace;
  for (const message of messages.flatMap(toolResultsOf)) {
    if (!Number.isFinite(message.timestamp) || message.timestamp < turnStartedAt) continue;
    const call = next?.blocks.flatMap((block) => block.toolCalls).find((entry) => entry.id === message.toolCallId);
    if (
      !call ||
      call.toolName !== message.toolName ||
      !Number.isFinite(call.startedAt) ||
      call.startedAt < turnStartedAt ||
      message.timestamp < call.startedAt ||
      (call.status !== 'pending' && call.status !== 'running')
    )
      continue;
    const result = toolResultToSharedResult(
      message,
      call.executionStartedAt === undefined ? 0 : message.timestamp - call.executionStartedAt,
    );
    const patch = buildConversationToolCompletion(call.id, call.toolName, result, call, message.timestamp);
    next = upsertRuntimeToolCall(next, patch);
  }
  return next;
}
