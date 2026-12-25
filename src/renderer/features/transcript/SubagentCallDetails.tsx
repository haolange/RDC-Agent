import { useI18n } from '../../i18n';
import { humanizeError } from '../../i18n/humanizeError';
import { CopyDiagnosticsButton } from '../../patterns/CopyDiagnostics';
import { InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { PlainButton } from '../../ui/PlainButton';
import { DelegationDiagnostics } from './DelegationDiagnostics';
import { useDelegationContent } from './useDelegationContent';
import { useScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { WorkDisclosure } from './WorkDisclosure';
import type { DelegationTraceHeader } from '@shared/types/delegationTrace';

type CallDetailsProps = {
  header: DelegationTraceHeader | null;
  sessionId?: string | null;
  parentToolCallId: string;
  executionId?: string;
  generation?: number;
};

function SentPrompt({
  sessionId,
  parentToolCallId,
  header,
}: Pick<CallDetailsProps, 'sessionId' | 'parentToolCallId' | 'header'>) {
  const { t } = useI18n();
  const [open, toggle] = useScopedWorkDisclosure('sent_prompt', false);
  const content = useDelegationContent({
    sessionId,
    parentToolCallId,
    childSessionId: header?.childSessionId,
    executionId: header?.executionId,
    generation: header?.generation,
    kind: 'sent_prompt',
    open,
    available: header?.sentPromptAvailable === true,
  });
  return (
    <WorkDisclosure
      variant="inline"
      title={t('chat.subagentSentPrompt')}
      open={open}
      pending={content.pending}
      onToggle={toggle}
    >
      {content.text ? <pre className="work-process-subagent-sent-prompt">{content.text}</pre> : null}
      {content.loading ? (
        <span role="status" aria-label={t('chat.subagentLoading')}>
          <Skeleton shape="line" count={2} inline />
        </span>
      ) : null}
      {content.error ? (
        <InlineError onRetry={content.retry} retryLabel={t('chat.subagentRetry')}>
          {t('chat.subagentRecordUnavailable')}
        </InlineError>
      ) : null}
      {content.hasMore ? (
        <PlainButton className="work-process-subagent-more" onClick={() => void content.loadMore()}>
          {t('chat.subagentShowMore')}
        </PlainButton>
      ) : null}
    </WorkDisclosure>
  );
}

export function SubagentCallDetails({
  header,
  sessionId,
  parentToolCallId,
  executionId,
  generation,
}: CallDetailsProps) {
  const { t } = useI18n();
  const facts = [
    { label: t('chat.subagentExecutionId'), value: header?.executionId ?? executionId },
    { label: t('chat.subagentGeneration'), value: header?.generation ?? generation },
    { label: t('chat.subagentTaskId'), value: header?.taskId },
    { label: t('chat.subagentChildSession'), value: header?.childSessionId },
  ].filter(({ value }) => value !== undefined && value !== '');
  const receipts = [
    ...(header?.invocationAvailable ? [{ kind: 'invocation' as const, label: t('chat.subagentInvocation') }] : []),
    ...(header?.parentReceiptAvailable ? [{ kind: 'parent_receipt' as const, label: t('chat.subagentReceipt') }] : []),
  ];
  return (
    <>
      {header?.sentPromptAvailable ? (
        <SentPrompt
          key={`${sessionId}:${header.childSessionId}:${header.executionId}:${header.generation}`}
          header={header}
          sessionId={sessionId}
          parentToolCallId={parentToolCallId}
        />
      ) : null}
      {header && sessionId && receipts.length > 0 ? (
        <DelegationDiagnostics
          key={`diagnostics:${sessionId}:${header.childSessionId}:${header.executionId}:${header.generation}`}
          location={{
            sessionId,
            parentToolCallId,
            childSessionId: header.childSessionId,
            executionId: header.executionId,
            generation: header.generation,
          }}
          receipts={receipts}
          facts={facts}
        />
      ) : facts.length > 0 ? (
        <CopyDiagnosticsButton facts={facts} className="work-process-subagent-identifiers-copy" />
      ) : null}
      {header?.error ? (
        <InlineError detail={header.error}>{humanizeError(header.error, t, 'chat.subagentFailedSummary')}</InlineError>
      ) : null}
    </>
  );
}
