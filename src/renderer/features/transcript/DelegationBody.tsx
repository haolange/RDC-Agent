import React from 'react';
import { MarkdownSourceProvider } from '../../patterns/Markdown/markdownSources';
import { MessageMarkdown } from '../../patterns/Markdown/MessageMarkdown';
import { useI18n } from '../../i18n';
import { Skeleton } from '../../ui/Skeleton';
import { PlainButton } from '../../ui/PlainButton';
import { DelegationTaskDocument } from './DelegationTaskDocument';
import type { useDelegationContent } from './useDelegationContent';

/** A delegation's task capsule or final reply, read page by page from the child session. */
export function DelegationBody({
  sessionId,
  kind,
  content,
  taskDisclosure,
}: {
  sessionId?: string | null;
  kind: 'task' | 'final';
  content: ReturnType<typeof useDelegationContent>;
  taskDisclosure?: Pick<
    React.ComponentProps<typeof DelegationTaskDocument>,
    'factsOpen' | 'constraintsOpen' | 'toggle'
  >;
}) {
  const { t } = useI18n();
  return (
    <>
      {content.text ? (
        kind === 'task' ? (
          !content.hasMore && taskDisclosure && <DelegationTaskDocument text={content.text} {...taskDisclosure} />
        ) : (
          <div className="work-process-subagent-final">
            <MarkdownSourceProvider sources={[]} sessionId={sessionId}>
              <MessageMarkdown content={content.text} deferHeavyPlugins={content.hasMore} />
            </MarkdownSourceProvider>
          </div>
        )
      ) : null}
      {content.loading ? (
        <span role="status" aria-label={t('chat.subagentLoading')}>
          <Skeleton shape="line" count={2} inline />
        </span>
      ) : null}
      {content.error ? (
        <PlainButton className="work-process-subagent-more" onClick={content.retry}>
          {t('chat.subagentRetry')}
        </PlainButton>
      ) : null}
      {content.hasMore ? (
        <PlainButton className="work-process-subagent-more" onClick={() => void content.loadMore()}>
          {t('chat.subagentShowMore')}
        </PlainButton>
      ) : null}
    </>
  );
}
