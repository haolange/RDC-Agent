import React from 'react';
import { useI18n } from '../../i18n';
import { InlineError } from '../../ui/InlineError';
import { humanizeError } from '../../i18n/humanizeError';
import { Skeleton } from '../../ui/Skeleton';
import { useSettingsNavigationStore } from '../../stores/settingsNavigationStore';
import { PlainButton } from '../../ui/PlainButton';
import { ScopedWorkDisclosure } from './ScopedWorkDisclosure';
import { useNestedWorkProcessContent, type WorkProcessContentProps } from './workProcessContentContext';
import { SubagentCallDetails } from './SubagentCallDetails';
import { DelegationDiagnostics } from './DelegationDiagnostics';
import { useDelegationContent } from './useDelegationContent';
import { DelegationBody } from './DelegationBody';
import { WorkDisclosure } from './WorkDisclosure';
import { subagentResultErrorCode, subagentTraceRetriable, type SubagentWorkRow } from './subagentRowModel';
import type { useSubagentDisclosure } from './useSubagentDisclosure';
import type { SubagentRowState } from './useSubagentRow';
import type { WorkProcessRow } from './workProcessTypes';

/** An opened delegation: its task, then its work process, final reply and call details as separate disclosures. */
/** The delegation's own process, rendered by the enclosing work process body. */
function NestedWorkProcess(props: WorkProcessContentProps) {
  const WorkProcessContent = useNestedWorkProcessContent();
  return <WorkProcessContent {...props} />;
}

export function SubagentRowBody({
  id,
  task,
  row,
  sessionId,
  state,
  disclosure,
}: {
  id: string;
  task: ReturnType<typeof useDelegationContent>;
  row: SubagentWorkRow;
  sessionId?: string | null;
  state: SubagentRowState;
  disclosure: ReturnType<typeof useSubagentDisclosure>;
}) {
  const { t } = useI18n();
  const openAgentSettings = useSettingsNavigationStore((store) => store.openAgent);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const { page, loading, headerLoading, hasEarlier, loadEarlier, retry, header, status } = state;
  const { workOpen, finalOpen, factsOpen, constraintsOpen, toggle } = disclosure;
  const delegation = {
    sessionId,
    parentToolCallId: row.id,
    childSessionId: header?.childSessionId,
    executionId: header?.executionId,
    generation: header?.generation,
  };
  const finalContent = useDelegationContent({
    ...delegation,
    kind: 'final',
    open: finalOpen && !state.finalShownInProcess,
    available: state.finalAvailable,
  });
  // Earlier steps load above what the reader sees; the transcript keeps its reading position.
  const loadEarlierWithAnchor = React.useCallback(async () => {
    const scroller = bodyRef.current?.closest('.chat-messages') as HTMLElement | null;
    const priorTop = scroller?.scrollTop ?? 0;
    const priorHeight = scroller?.scrollHeight ?? 0;
    await loadEarlier();
    requestAnimationFrame(() => {
      if (scroller && Math.abs(scroller.scrollTop - priorTop) < 2) {
        scroller.scrollTop = priorTop + scroller.scrollHeight - priorHeight;
      }
    });
  }, [loadEarlier]);
  const renderToolDiagnostics = React.useCallback(
    (tool: Extract<WorkProcessRow, { type: 'tool' }>) =>
      tool.hasDelegatedReceipt && sessionId && header?.childSessionId ? (
        <DelegationDiagnostics
          key={`${sessionId}:${header.childSessionId}:${header.executionId}:${header.generation}`}
          location={{
            sessionId,
            parentToolCallId: row.id,
            childSessionId: header.childSessionId,
            executionId: header.executionId,
            generation: header.generation,
          }}
          receipts={[{ kind: 'tool_receipt', stepId: tool.id, label: t('chat.subagentToolReceipt') }]}
          facts={tool.diagnostics}
        />
      ) : null,
    [sessionId, row.id, header?.childSessionId, header?.executionId, header?.generation, t],
  );
  const loadingLines = (
    <span role="status" aria-label={t('chat.subagentLoading')}>
      <Skeleton shape="line" count={2} inline />
    </span>
  );

  return (
    <div ref={bodyRef} id={id} className="work-process-subagent-body">
      {header?.status === 'failed' && header.configurationError ? (
        <InlineError
          detail={header.error}
          onRetry={() => openAgentSettings(header.profile)}
          retryLabel={t('chat.subagentOpenAgentSettings')}
        >
          {t('chat.subagentConfigurationFailed')}
        </InlineError>
      ) : null}
      {/* A delegation refused before the child received its task shows why; one that started shows its process. */}
      {!headerLoading && !header?.taskAvailable && status === 'failed' && row.resultPreview ? (
        <InlineError detail={row.resultPreview}>
          {humanizeError(subagentResultErrorCode(row), t, 'chat.subagentFailedSummary')}
        </InlineError>
      ) : null}
      <div className="work-process-subagent-task" aria-label={t('chat.subagentTask')}>
        {!headerLoading && !header && row.task ? <p className="work-process-subagent-task-text">{row.task}</p> : null}
        <DelegationBody content={task} kind="task" taskDisclosure={{ factsOpen, constraintsOpen, toggle }} />
        {!headerLoading && header?.taskUnavailableReason ? (
          <span className="work-process-subagent-note">{t('chat.subagentContentUnavailable')}</span>
        ) : null}
      </div>
      <WorkDisclosure
        title={t('chat.subagentProcess')}
        preview={state.processPreview}
        open={workOpen}
        pending={(loading || headerLoading) && !page.steps.length && !page.error}
        onToggle={() => toggle('workOpen')}
        bodyClassName="work-process-subagent-process-body"
      >
        {page.error ? (
          <InlineError
            detail={page.errorDetail ?? page.error}
            onRetry={subagentTraceRetriable(page.error) ? retry : undefined}
            retryLabel={t('chat.subagentRetry')}
          >
            {humanizeError(page.error, t, 'chat.subagentTraceUnavailable')}
          </InlineError>
        ) : null}
        {loading || headerLoading ? loadingLines : null}
        {!loading && !headerLoading && !page.error && page.steps.length === 0 ? (
          <span className="work-process-subagent-note">{t('chat.subagentNoActions')}</span>
        ) : null}
        <NestedWorkProcess
          embedded
          density="compact"
          presentation={state.presentation}
          sessionId={sessionId}
          renderToolDiagnostics={renderToolDiagnostics}
          active={row.status === 'running'}
          leadingContent={
            hasEarlier ? (
              <PlainButton className="work-process-subagent-more" onClick={() => void loadEarlierWithAnchor()}>
                {t('chat.subagentShowEarlier')}
              </PlainButton>
            ) : null
          }
          disclosureScope={`${sessionId ?? ''}\u0000${row.id}`}
        />
      </WorkDisclosure>
      <WorkDisclosure
        title={t('chat.subagentFinal')}
        preview={state.finalPreview}
        open={finalOpen}
        pending={finalContent.pending}
        onToggle={() => toggle('finalOpen')}
        disabled={!state.finalAvailable}
      >
        {state.finalShownInProcess ? (
          <span className="work-process-subagent-note">{t('chat.subagentFinalShownAbove')}</span>
        ) : (
          <DelegationBody sessionId={sessionId} kind="final" content={finalContent} />
        )}
      </WorkDisclosure>
      <div className="work-process-subagent-details">
        <ScopedWorkDisclosure scope={`${sessionId ?? ''}:${row.id}:details`}>
          <SubagentCallDetails
            header={header}
            sessionId={sessionId}
            parentToolCallId={row.id}
            executionId={row.executionId}
            generation={row.generation}
          />
        </ScopedWorkDisclosure>
      </div>
    </div>
  );
}
