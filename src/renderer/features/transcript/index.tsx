import React from 'react';
import {
  selectConversationMessageCount,
  selectLatestMessageActivityAt,
  useConversationStore,
} from '../../stores/conversationStore';
import { useTranscriptScroll } from './useTranscriptScroll';
import { ConversationThread } from './ConversationThread';
import { ReplyAnnouncer } from './ReplyAnnouncer';
import type { AgentMode } from '@shared/types/layout';
import './AgentChat.css';
import './AgentChat.markdown.css';
import './AgentChat.extras.css';
import '../../patterns/Markdown/markdown-code.css';

export const AgentChat: React.FC<{ mode: AgentMode }> = ({ mode }) => {
  const messageCount = useConversationStore(selectConversationMessageCount);
  const sendingRequest = useConversationStore(({ conversationMessages }) => {
    const last = conversationMessages.at(-1);
    const user = conversationMessages.at(-2);
    return last?.role === 'assistant' &&
      last.status === 'streaming' &&
      user?.role === 'user' &&
      user.requestId === last.requestId
      ? last.requestId
      : undefined;
  });
  const latestMessageActivityAt = useConversationStore(selectLatestMessageActivityAt);
  const { scrollContainerRef, handleScroll, handleDetailCapture } = useTranscriptScroll(
    messageCount,
    latestMessageActivityAt,
    sendingRequest,
  );
  const isEmpty = messageCount === 0;

  return (
    <div className={`agent-chat ${isEmpty ? 'is-empty' : ''}`} data-testid="agent-chat">
      <div className="chat-top-hard-stop" aria-hidden="true" />
      <div className="chat-top-transition-fade" aria-hidden="true" />
      <div
        ref={scrollContainerRef}
        className={`chat-messages scrollbar-thin ${isEmpty ? 'chat-messages-empty' : ''}`}
        data-testid="chat-messages"
        onScroll={handleScroll}
        onClickCapture={handleDetailCapture}
        onKeyDownCapture={handleDetailCapture}
      >
        <ConversationThread mode={mode} />
      </div>
      <ReplyAnnouncer />
    </div>
  );
};

export default AgentChat;
