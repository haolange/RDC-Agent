/** Windowed messages with measured row heights, including expanded work cards. */
import React, { useMemo } from 'react';
import { useWindowedList } from '../../lib/useWindowedList';
import { WindowedListSpacer } from '../../lib/WindowedListSpacer';
import type { ConversationMessage } from '@shared/types/conversation';

const VIRTUALIZE_THRESHOLD = 48;
const VIRTUALIZE_WEIGHT_THRESHOLD = 24_000;
const TOOL_CALL_WEIGHT = 400;
const SPACER_CLASS = 'conversation-thread-spacer';
const transcriptScroller = (list: HTMLElement) => list.closest<HTMLElement>('.chat-messages');

function messageTranscriptWeight(message: ConversationMessage): number {
  let weight = message.content.length;
  for (const block of message.workTrace?.blocks ?? []) {
    weight += block.toolCalls.length * TOOL_CALL_WEIGHT;
    for (const item of block.items ?? []) {
      weight += item.kind === 'text' ? item.text.length : (item.thinking.text?.length ?? 0);
    }
  }
  return weight;
}

export function shouldVirtualizeMessages(messages: readonly ConversationMessage[]): boolean {
  if (messages.length > VIRTUALIZE_THRESHOLD) return true;
  let totalWeight = 0;
  for (const message of messages) {
    totalWeight += messageTranscriptWeight(message);
    if (totalWeight > VIRTUALIZE_WEIGHT_THRESHOLD) return true;
  }
  return false;
}

interface Props {
  messages: ConversationMessage[];
  renderMessage: (msg: ConversationMessage, index: number) => React.ReactNode;
  estimateHeight?: number;
  overscan?: number;
  className?: string;
  'data-testid'?: string;
}

/** Rows are keyed by message id: a send's messages carry main's ids from the start, so a row keeps its height and DOM. */
export const VirtualMessageList: React.FC<Props> = ({
  messages,
  renderMessage,
  estimateHeight = 160,
  overscan = 6,
  className,
  'data-testid': testId,
}) => {
  const keys = useMemo(() => messages.map((message) => message.id), [messages]);
  const virtualized = useMemo(() => shouldVirtualizeMessages(messages), [messages]);
  const { listRef, range, spacers } = useWindowedList<HTMLOListElement>({
    keys,
    enabled: virtualized,
    estimate: estimateHeight,
    overscan,
    initialCount: 24,
    scrollerOf: transcriptScroller,
    spacerClassName: SPACER_CLASS,
  });
  const item = (message: ConversationMessage, index: number) => (
    <li
      key={message.id}
      className="conversation-thread-item"
      data-message-role={message.role}
      data-message-status={message.status ?? 'complete'}
    >
      {renderMessage(message, index)}
    </li>
  );

  if (!virtualized)
    return (
      <ol
        ref={listRef}
        className={className}
        data-testid={testId}
        data-message-count={messages.length}
        data-virtualized="false"
      >
        {messages.map(item)}
      </ol>
    );

  return (
    <ol
      ref={listRef}
      className={`${className ?? ''} conversation-thread-virtual`.trim()}
      data-testid={testId}
      data-message-count={messages.length}
      data-virtualized="true"
    >
      <WindowedListSpacer className={SPACER_CLASS} height={spacers.top} />
      {messages.slice(range.start, range.end).map((message, index) => item(message, range.start + index))}
      <WindowedListSpacer className={SPACER_CLASS} height={spacers.bottom} />
    </ol>
  );
};
