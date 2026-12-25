import { useRef, useState, useLayoutEffect } from 'react';
import { isAutomaticToolApproval } from '@shared/utils/toolApproval';
import { isPendingUserInput } from '../../lib/isPendingUserInput';
import { formatClockTime } from '../../lib/formatTime';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { useToolLabel, useContextAgentName } from '../../patterns/context-panel/contextPanelHost';
import { Icon } from '../../ui/Icon';
import { useElectronApi } from '../../hooks/useElectronApi';
import { useI18n } from '../../i18n';
import { FailureAlert } from '../../patterns/FailureAlert';
import { useConversationStore } from '../../stores/conversationStore';
import { EmptyState } from '../../ui/EmptyState';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import type { ConversationMessage, ConversationWorkBlock } from '@shared/types/conversation';
import './turn-steering-panel.css';

export function TurnSteeringPanel({ sessionId }: { sessionId: string | null }) {
  const { t } = useI18n();
  const latest = useConversationStore((state) =>
    state.conversationMessages.findLast((m) => m.sessionId === sessionId && m.role === 'assistant'),
  );
  const active = latest?.status === 'streaming' || latest?.status === 'draft';
  if (!sessionId || !latest || !active) {
    const settled = latest?.workTrace?.blocks.filter((b) => b.kind === 'user_steering' && b.status !== 'pending') ?? [];
    if (latest && settled.length)
      return (
        <div className="turn-steering-panel">
          <div className="steering-status">
            <Icon name="background-message" size={16} />
            <strong>{t('chat.steeringComplete')}</strong>
          </div>
          <Receipts records={settled} />
        </div>
      );
    return (
      <EmptyState
        variant="page"
        className="right-rail-empty-state"
        title={t('control.rightRail.steering.empty')}
        visual={
          <div className="steering-mark" aria-hidden="true">
            <Icon name="background-message" size={20} />
          </div>
        }
      />
    );
  }
  return <ActiveTurnInput key={latest.turnId} sessionId={sessionId} message={latest} />;
}

function Receipts({ records }: { records: ConversationWorkBlock[] }) {
  const { t, language } = useI18n();
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const el = list.current!;
    el.scrollTop = el.scrollHeight;
  }, [records.length]);
  return (
    <ol ref={list} className="turn-steering-records" aria-label={t('control.rightRail.steering.title')}>
      {records.map((r) => {
        const delivered = r.status === 'complete',
          pending = r.status === 'pending';
        return (
          <li key={r.id} className={delivered ? 'is-delivered' : pending ? 'is-pending' : 'is-failed'}>
            <span role="status">
              <Icon name={delivered ? 'check' : pending ? 'background-message' : 'warning'} size={14} />
              {t(delivered ? 'chat.steeringDelivered' : pending ? 'chat.steeringPending' : 'chat.steeringFailed')}
              <time dateTime={new Date(r.startedAt).toISOString()}>{formatClockTime(language, r.startedAt)}</time>
            </span>
            <p>{r.summary}</p>
          </li>
        );
      })}
    </ol>
  );
}

function ActiveTurnInput({ sessionId, message }: { sessionId: string; message: ConversationMessage }) {
  const api = useElectronApi();
  const { t } = useI18n();
  const agentName = useContextAgentName();
  const agent = agentName(message.agentId ?? null);
  const toolLabel = useToolLabel();
  const live =
    message.workTrace?.blocks
      .flatMap((block) => block.toolCalls)
      .filter((call) => call.status === 'running' || call.status === 'pending') ?? [];
  const status = live.some(({ approval }) => approval?.status === 'pending' && !isAutomaticToolApproval(approval))
    ? 'chat.workProcessApprovalPending'
    : live.some(isPendingUserInput)
      ? 'chat.workProcessUserAnswerPending'
      : 'chat.workProcessHeadlineRunning';
  const delegates = live.filter((call) => call.delegation);
  const tool = live.findLast((call) => !call.delegation && !isPendingUserInput(call));
  const stored = useWorkspaceStore((s) => (s.current?.sessionId === sessionId ? s.current.value.steering : undefined));
  const [local, setLocal] = useState('');
  const value = stored ?? local;
  const editor = useRef<HTMLTextAreaElement>(null);
  const busy = useRef(false);
  function write(content: string, expected?: string) {
    const current = useWorkspaceStore.getState().current;
    if (current?.sessionId === sessionId)
      current.change((v) => (expected !== undefined && v.steering !== expected ? v : { ...v, steering: content }));
    else setLocal((old) => (expected !== undefined && old !== expected ? old : content));
  }
  const tasks = message.workTrace?.blocks.findLast((b) => b.taskSnapshot)?.taskSnapshot;
  const task = tasks?.items.find((item) => (item.displayState ?? item.status) === 'in_progress');
  const [include, setInclude] = useState<string | null>(null);
  const linked = tasks?.items.find((item) => item.taskId === include);
  const content = [linked ? t('chat.steeringTask', { n: linked.number, title: linked.title }) : '', value.trim()]
    .filter(Boolean)
    .join('\n');

  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ reason: unknown } | null>(null);
  const label = t('control.rightRail.steering.input');
  const records = message.workTrace?.blocks.filter((block) => block.kind === 'user_steering') ?? [];

  const send = async (content: string) => {
    if (!api || busy.current || !value.trim() || content.length > 16000) return;
    busy.current = true;
    setSending(true);
    setFailure(null);
    try {
      await api.conversation.steerTurn({ sessionId, turnId: message.turnId, content });
      write('', value);
      setInclude(null);
      editor.current?.focus({ preventScroll: true });
    } catch (reason) {
      setFailure({ reason });
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  return (
    <div className="turn-steering-panel">
      <div className="steering-live">
        <div className="steering-status">
          <span className="steering-beacon" />
          <strong>
            {agent && <span>{agent}</span>}
            {t(status)}
          </strong>
          {tasks ? (
            <span>
              {tasks.completed} / {tasks.total}
            </span>
          ) : null}
        </div>
        {task || live.length ? (
          <div className="steering-activity">
            {task && <p>{task.title}</p>}
            {delegates.map((call) => {
              const { profile, task: assignment } = call.delegation!;
              return (
                <div key={call.id} className="steering-delegate">
                  <div>
                    <Icon name="background-message" size={14} />
                    <strong>{agentName(profile) ?? toolLabel(call.toolName)}</strong>
                    <span>
                      {t(call.status === 'pending' ? 'chat.subagentQueued' : 'chat.workProcessStatusRunning')}
                    </span>
                  </div>
                  {assignment && <p>{assignment.trim().split(/(?<=[。！？])|(?<=\.)\s+|\n/, 1)[0]}</p>}
                </div>
              );
            })}
            {tool && <div className="steering-activity-label">{toolLabel(tool.toolName)}</div>}
          </div>
        ) : null}
      </div>
      {records.length > 0 ? <Receipts records={records} /> : null}
      <div className="steering-compose">
        <div className="steering-intents">
          {(['focus', 'check'] as const).map((intent) => (
            <Button
              key={intent}
              size="sm"
              variant="ghost"
              onClick={() => {
                const prefix = t(intent === 'focus' ? 'chat.steeringFocusDraft' : 'chat.steeringCheckDraft');
                write((value ? value + '\n' : '') + prefix);
                editor.current?.focus({ preventScroll: true });
              }}
              disabled={sending || value.length > 15900}
            >
              <Icon name={intent === 'focus' ? 'capture' : 'check'} size={14} />
              {t(intent === 'focus' ? 'chat.steeringFocus' : 'chat.steeringCheck')}
            </Button>
          ))}
        </div>
        <form
          className="turn-steering-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!sending && value.trim()) void send(content);
          }}
        >
          {task || linked ? (
            <Button
              size="sm"
              variant="ghost"
              className="steering-target"
              aria-pressed={Boolean(linked)}
              onClick={() => setInclude(linked ? null : task!.taskId)}
            >
              <Icon name={linked ? 'close' : 'plus'} size={14} />
              {t('chat.steeringLink', { n: (linked ?? task)!.number })}
            </Button>
          ) : null}
          <Textarea
            ref={editor}
            chrome="plain"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(content);
              }
            }}
            aria-label={label}
            placeholder={label}
            value={value}
            minRows={2}
            maxRows={6}
            maxLength={16_000}
            onChange={(event) => write(event.target.value)}
          />
          <div className="steering-foot">
            <span>
              {content.length > 15000
                ? content.length + ' / 16000'
                : t('control.rightRail.steering.shortcut')
                    .split('+')
                    .map((key) => <kbd key={key}>{key}</kbd>)}
            </span>
            <Button
              type="submit"
              size="sm"
              loading={sending}
              disabled={!api || !value.trim() || sending || content.length > 16000}
              aria-busy={sending}
            >
              <Icon name="arrow-up" size={14} />
              {t('control.rightRail.steering.send')}
            </Button>
          </div>
        </form>
      </div>
      {failure ? <FailureAlert contextKey="control.rightRail.steering.failed" reason={failure.reason} /> : null}
    </div>
  );
}
