import { cloneToolCall } from './workTraceToolCallClone';
import type { ThinkingArtifact } from '@shared/types/reasoning';
import type {
  ConversationLoopItem,
  ConversationLoopResult,
  ConversationLoopResultStatus,
  ConversationToolCall,
  ConversationWorkBlock,
} from '@shared/types/conversation';

export { cloneToolCall };

export function cloneThinkingArtifact(thinking: ThinkingArtifact | undefined): ThinkingArtifact | undefined {
  return thinking
    ? {
        ...thinking,
        continuation: thinking.continuation ? { ...thinking.continuation } : undefined,
      }
    : undefined;
}

function cloneLoopResult(result: ConversationLoopResult | undefined): ConversationLoopResult | undefined {
  return result
    ? {
        ...result,
        providerOutputRefs: result.providerOutputRefs?.map((ref) => ({ ...ref })),
        toolCallIds: result.toolCallIds.slice(),
      }
    : undefined;
}

export function cloneLoopItem(item: ConversationLoopItem): ConversationLoopItem {
  return item.kind === 'text'
    ? { ...item, providerOutputRef: { ...item.providerOutputRef } }
    : { ...item, providerOutputRef: { ...item.providerOutputRef }, thinking: cloneThinkingArtifact(item.thinking)! };
}

export function normalizeLoopResult(
  result: ConversationLoopResult | undefined,
  blockStatus: ConversationWorkBlock['status'] | ConversationLoopResultStatus,
  toolCalls: ConversationToolCall[],
): ConversationLoopResult {
  const status: ConversationLoopResultStatus =
    result?.status ??
    (blockStatus === 'running' || blockStatus === 'pending' || blockStatus === 'streaming' ? 'streaming' : 'complete');
  return {
    ...(result?.stopReason ? { stopReason: result.stopReason } : {}),
    ...(result?.outputPhase ? { outputPhase: result.outputPhase } : {}),
    ...(result?.providerOutputRefs?.length
      ? { providerOutputRefs: uniqueProviderOutputRefs(result.providerOutputRefs) }
      : {}),
    status,
    toolCallIds: uniqueStrings([...(result?.toolCallIds ?? []), ...toolCalls.map((toolCall) => toolCall.id)]),
  };
}

export function cloneWorkBlock(block: ConversationWorkBlock): ConversationWorkBlock {
  const toolCalls = block.toolCalls.map(cloneToolCall);
  const result =
    block.kind === 'llm_turn'
      ? normalizeLoopResult(block.result, block.status, toolCalls)
      : cloneLoopResult(block.result);
  return {
    ...block,
    ...(result ? { result } : {}),
    ...(block.items ? { items: block.items.map(cloneLoopItem) } : {}),
    toolCalls,
  };
}

export function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

export function uniqueProviderOutputRefs<
  T extends {
    protocol: string;
    responseId?: string;
    providerBlockKey: string;
    sourceIndex?: number;
    itemId?: string;
    contentIndex: number;
  },
>(refs: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const ref of refs) {
    const key = [
      ref.protocol,
      ref.responseId ?? '',
      ref.providerBlockKey,
      ref.sourceIndex ?? '',
      ref.itemId ?? '',
      ref.contentIndex,
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...ref });
  }
  return unique;
}
