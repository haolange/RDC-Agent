import React, { useMemo, useState } from 'react';
import { parseInvestigationRecordLink } from '@shared/types/renderdocInvestigation';
import { hasPlanReviewInteraction } from '@shared/conversation/planReviewPresentation';
import { MessageMarkdown } from '../../patterns/Markdown/MessageMarkdown';
import { MarkdownSourceProvider } from '../../patterns/Markdown/markdownSources';
import { MarkdownSourcesRow } from '../../patterns/Markdown/MarkdownSourcesRow';
import { InlineError } from '../../ui/InlineError';
import { useConversationStore } from '../../stores/conversationStore';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useI18n } from '../../i18n';
import { formatClockTime } from '../../lib/formatTime';
import { WorkProcess } from './WorkProcess';
import { MessageActions } from './MessageActions';
import { UserBubbleEditor } from './UserBubbleEditor';
import { MessageAttachments } from './MessageAttachments';
import { HandoffSuggestionRow } from './HandoffSuggestionRow';
import { SystemMessage } from './SystemMessage';
import { answerSources } from './answerSources';
import { planDeliverables } from './planDeliverables';
import { PlanReplyCard } from './PlanReplyCard';
import { resolveDiagnosticText } from './systemMessagePresentation';
import type { ConversationMessage, ConversationMessageStatus } from '@shared/types/conversation';

interface MessageBubbleProps {
  message: ConversationMessage;
}

const StreamingCursor: React.FC = () => <span className="conversation-streaming-cursor" aria-hidden="true" />;

const renderContentWithCursor = (content: string, status: ConversationMessageStatus | undefined): React.ReactNode => {
  const showCursor = status === 'streaming' || status === 'draft';
  if (!content && showCursor) {
    return (
      <span className="conversation-bubble-streaming-empty">
        <StreamingCursor />
      </span>
    );
  }
  return (
    <>
      <MessageMarkdown content={content} deferHeavyPlugins={showCursor} />
      {showCursor ? <StreamingCursor /> : null}
    </>
  );
};

const MessageMetaBar: React.FC<{
  message: ConversationMessage;
  time: string;
  status?: ConversationMessageStatus;
  onEditResend?: (content: string) => void;
}> = ({ message, time, status, onEditResend }) => {
  const { t } = useI18n();
  const branchState = useConversationStore((state) => state.branchState);
  return (
    <footer className="conversation-message-footer">
      {time ? <span className="conversation-message-time">{time}</span> : null}
      {status === 'streaming' ? (
        <span className="conversation-message-streaming-tag">{t('chat.messageStreaming')}</span>
      ) : null}
      {status === 'error' ? (
        <span className="conversation-message-status-tag is-error">{t('chat.messageError')}</span>
      ) : null}
      {/* A Working header already says 已停止; the tag only speaks for replies stopped before any work showed. */}
      {status === 'stopped' && !message.workTrace?.blocks.length ? (
        <span className="conversation-message-status-tag is-stopped">
          {t(message.stopCause === 'app-shutdown' ? 'chat.messageStoppedAtShutdown' : 'chat.messageStopped')}
        </span>
      ) : null}
      <MessageActions message={message} branchState={branchState} onEditResend={onEditResend} />
    </footer>
  );
};

/** A plain-text bubble keeps the label of a versioned record. Edit, resend and copy retain the source. */
function plainUserText(content: string): string {
  if (!content.includes('](session://investigation/records/')) return content;
  return content.replace(
    /\[((?:\\[\\\[\]]|[^\[\]\\\n])+)\]\((session:\/\/investigation\/records\/[^\s()]+)\)/gu,
    (source: string, label: string, href: string) =>
      parseInvestigationRecordLink(href) ? label.replace(/\\([\\\[\]])/gu, '$1') : source,
  );
}

const UserBubble: React.FC<{ message: ConversationMessage }> = ({ message }) => {
  const { language } = useI18n();
  const time = formatClockTime(language, message.createdAt);
  const composerMarkdown = useAppSettingsStore((state) => state.settings.appearance.composerMarkdown);
  const surfacePrompt = message.inputSource === 'host' && !message.planReference;
  const [editState, setEditState] = useState<{ draft: string; error: string } | null>(null);

  const beginEdit = () => setEditState({ draft: message.content, error: '' });
  const cancelEdit = () => setEditState(null);
  const handleEditError = (draft: string, error: string) => setEditState({ draft, error });

  return (
    <article
      className={`conversation-message conversation-message-user ${editState ? 'conversation-message-editing' : ''}`}
      data-testid="message-bubble-user"
      data-message-id={message.id}
    >
      <div className="conversation-message-row">
        <div className="conversation-message-stack">
          {message.attachments && message.attachments.length > 0 ? (
            <MessageAttachments attachments={message.attachments} />
          ) : null}
          {editState ? (
            <UserBubbleEditor
              message={message}
              initialDraft={editState.draft}
              initialError={editState.error}
              onCancel={cancelEdit}
              onError={handleEditError}
            />
          ) : (
            <>
              <div className="conversation-bubble conversation-bubble-user">
                {composerMarkdown || surfacePrompt ? (
                  <MessageMarkdown content={message.content} interactive={!surfacePrompt} />
                ) : (
                  <span className="conversation-bubble-text">{plainUserText(message.content)}</span>
                )}
              </div>
              {/* A handoff that executes or revises a reviewed plan is bound to it; a rewrite could not carry that. */}
              <MessageMetaBar
                message={message}
                time={time}
                onEditResend={message.planReference ? undefined : beginEdit}
              />
            </>
          )}
        </div>
      </div>
    </article>
  );
};

const AssistantBubble: React.FC<{ message: ConversationMessage }> = ({ message }) => {
  const { t, language } = useI18n();
  const agentId = message.agentId;
  const time = formatClockTime(language, message.createdAt);
  const trace = message.workTrace ?? null;
  const status: ConversationMessageStatus = message.status ?? 'complete';
  const isInProgress = status === 'streaming' || status === 'draft';
  const hasContent = Boolean(message.content && message.content.length > 0);
  const showContentBubble = hasContent || (!trace && isInProgress);
  // 诊断文案已由气泡正文承载时不再重复渲染独立诊断块，避免同一信息三重显示。
  const showDiagnosticBlock = Boolean(
    message.diagnostic && message.diagnostic.userMessage.trim() !== message.content.trim(),
  );
  // Links to pages this turn read become citations, in the Work Process final answer and in the bubble alike.
  const sources = useMemo(() => answerSources(trace), [trace]);
  // A settled reply that delivered an approved plan carries it as its own card, below Working.
  const plans = useMemo(() => (isInProgress ? [] : planDeliverables(trace)), [isInProgress, trace]);
  return (
    <MarkdownSourceProvider sources={sources} sessionId={message.sessionId}>
      <article
        className={`conversation-message conversation-message-assistant status-${status}`}
        data-testid="message-bubble-assistant"
        data-message-id={message.id}
        data-agent-id={agentId ?? 'assistant'}
      >
        <div className="conversation-message-row">
          <div className="conversation-message-stack">
            {/* A running turn always shows it is working; a settled one shows Working only when it has content. */}
            {trace && (trace.status === 'running' || trace.blocks.length > 0 || trace.summary) ? (
              <WorkProcess
                trace={trace}
                sessionId={message.sessionId}
                rowKey={message.id}
                answer={message.content}
                stopCause={message.stopCause}
              />
            ) : null}
            {message.workTraceDiscarded ? (
              <p className="conversation-message-trace-note" data-testid="conversation-trace-discarded">
                {t('chat.workTraceDiscarded')}
              </p>
            ) : null}
            {message.attachments && message.attachments.length > 0 ? (
              <MessageAttachments attachments={message.attachments} />
            ) : null}
            {showContentBubble ? (
              <div className="conversation-bubble conversation-bubble-assistant">
                {renderContentWithCursor(message.content, status)}
              </div>
            ) : null}
            {plans.map((plan) => (
              <PlanReplyCard key={plan.planId} plan={plan} sessionId={message.sessionId} />
            ))}
            {!isInProgress &&
            !hasPlanReviewInteraction(trace) &&
            message.handoffSuggestions &&
            message.handoffSuggestions.length > 0 ? (
              <HandoffSuggestionRow suggestions={message.handoffSuggestions} />
            ) : null}
            {showDiagnosticBlock && message.diagnostic ? (
              <InlineError
                data-testid="conversation-message-diagnostic"
                detail={[message.diagnostic.code, message.diagnostic.technicalMessage].filter(Boolean).join('\n')}
              >
                {resolveDiagnosticText(message.diagnostic, t)}
              </InlineError>
            ) : null}
            {!isInProgress && hasContent ? <MarkdownSourcesRow content={message.content} /> : null}
            {!isInProgress ? <MessageMetaBar message={message} time={time} status={status} /> : null}
          </div>
        </div>
      </article>
    </MarkdownSourceProvider>
  );
};

const MessageBubbleInner: React.FC<MessageBubbleProps> = ({ message }) => {
  if (message.role === 'user') {
    return <UserBubble message={message} />;
  }
  if (message.role === 'assistant') {
    return <AssistantBubble message={message} />;
  }
  return <SystemMessage message={message} />;
};

export const MessageBubble = React.memo(MessageBubbleInner);

export default MessageBubble;
