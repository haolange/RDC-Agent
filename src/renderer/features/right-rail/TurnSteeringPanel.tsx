import { useState } from 'react';
import { useElectronApi } from '../../hooks/useElectronApi';
import { useI18n } from '../../i18n';
import { FailureAlert } from '../../patterns/FailureAlert';
import { useConversationStore } from '../../stores/conversationStore';
import { Button } from '../../ui/Button';
import { Textarea } from '../../ui/Textarea';
import type { ConversationMessage } from '@shared/types/conversation';
import './turn-steering-panel.css';

export function TurnSteeringPanel({ sessionId }: { sessionId: string | null }) {
  const { t } = useI18n();
  const active = useConversationStore((state) =>
    state.conversationMessages.findLast(
      (message) =>
        message.sessionId === sessionId &&
        message.role === 'assistant' &&
        (message.status === 'draft' || message.status === 'streaming'),
    ),
  );
  if (!sessionId || !active) {
    // No turn to steer: the outline of the input that opens while the agent works, then what it is for.
    return (
      <div className="turn-steering-idle-state">
        <span className="turn-steering-ghost" aria-hidden="true">
          <span className="turn-steering-ghost-field" />
          <span className="turn-steering-ghost-send" />
        </span>
        <p className="turn-steering-idle">{t('control.rightRail.steering.empty')}</p>
      </div>
    );
  }
  return <ActiveTurnInput key={active.turnId} sessionId={sessionId} message={active} />;
}

function ActiveTurnInput({ sessionId, message }: { sessionId: string; message: ConversationMessage }) {
  const api = useElectronApi();
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ reason: unknown } | null>(null);
  const label = t('control.rightRail.steering.input');
  const records = message.workTrace?.blocks.filter((block) => block.kind === 'user_steering') ?? [];

  const send = async (content: string) => {
    if (!api) return;
    setSending(true);
    setFailure(null);
    try {
      await api.conversation.steerTurn({ sessionId, turnId: message.turnId, content });
      setValue((current) => (current.trim() === content ? '' : current));
    } catch (reason) {
      setFailure({ reason });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="turn-steering-panel">
      {records.length > 0 ? (
        <ol className="turn-steering-records" aria-label={t('control.rightRail.steering.title')}>
          {records.map((record) => (
            <li key={record.id}>
              <p>{record.summary}</p>
              <span role="status">
                {t(record.status === 'complete' ? 'chat.workSteeringDelivered' : 'chat.workSteeringAccepted')}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      <form
        className="turn-steering-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!sending && value.trim()) void send(value.trim());
        }}
      >
        <Textarea
          aria-label={label}
          placeholder={label}
          value={value}
          minRows={2}
          maxRows={6}
          maxLength={16_000}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={!api || !value.trim() || sending} aria-busy={sending}>
          {t('control.rightRail.steering.send')}
        </Button>
      </form>
      {failure ? <FailureAlert contextKey="control.rightRail.steering.failed" reason={failure.reason} /> : null}
    </div>
  );
}
