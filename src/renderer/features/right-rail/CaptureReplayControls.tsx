import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { IconButton } from '../../ui/IconButton';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import { Slider } from '../../ui/Slider';
import { Chevron } from '../../ui/Chevron';
import { InlineError } from '../../ui/InlineError';
import { errorDetail } from '../../lib/errorDetail';
import { isImeComposing } from '../../lib/ime';
import { createReplayApplyQueue } from './replayApplyQueue';
import { applyReplayEvent, type CaptureScope } from './capturePanelActions';
import type { CaptureReplayApplyRequest, CaptureReplayState } from '@shared/types/captureReplay';

function ReplayTarget({
  state,
  eventId,
  applying,
  disabled,
  select,
}: {
  state: CaptureReplayState | null;
  eventId: number | null | undefined;
  applying: boolean;
  disabled: boolean;
  select: (id: number, flush: boolean, target: CaptureReplayApplyRequest['target']) => void;
}) {
  const { t } = useI18n();
  if (!state) return null;
  const imagePending = Boolean(state.image && state.imageEventId !== state.appliedEventId);
  const { imageEventId } = state;
  const showingPrevious = imageEventId != null && imageEventId !== eventId;
  const targets = state.targets;
  const targetLabel = (target: (typeof targets)[number]) =>
    target.outputSlot === null
      ? t('control.replay.final')
      : t('control.replay.colorTarget', { slot: target.outputSlot });

  return (
    (targets.length > 1 || applying || imagePending || showingPrevious) && (
      <div className="capture-image-toolbar">
        {targets.length > 1 ? (
          <Select
            dataTestId="capture-color-target"
            ariaLabel={t('control.replay.color')}
            value={state.target?.textureId ?? ''}
            disabled={disabled || state.appliedEventId == null || applying}
            options={targets.map((target) => ({ value: target.textureId, label: targetLabel(target) }))}
            onChange={(textureId) => state.appliedEventId != null && select(state.appliedEventId, true, { textureId })}
          />
        ) : null}
        {showingPrevious && (
          <span className="capture-workspace-eid">{t('control.replay.shownEvent', { id: imageEventId })}</span>
        )}
        {(applying || imagePending) &&
          (!showingPrevious || state.appliedEventId !== state.imageEventId) &&
          state.appliedEventId != null && (
            <span className="capture-image-applied-eid">
              {t('control.replay.appliedEvent', { id: state.appliedEventId })}
            </span>
          )}
      </div>
    )
  );
}

export function CaptureReplayControls({
  scope,
  state,
  disabled,
  receive,
}: {
  scope: CaptureScope;
  state: CaptureReplayState | null;
  disabled: boolean;
  receive: (state: CaptureReplayState) => void;
}) {
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const queue = useMemo(
    () =>
      createReplayApplyQueue<CaptureReplayApplyRequest>(
        async (request) => {
          if (disabled || request.projectId !== scope.projectId || request.sessionId !== scope.sessionId) return;
          const next = await applyReplayEvent(request);
          if (next.generation !== state?.generation) return;
          receive(next);
          setRequested((value) => (value === request.eventId ? null : value));
        },
        (reason) => {
          setError(errorDetail(reason));
          setRequested(null);
        },
      ),
    [scope, state?.generation, receive, disabled],
  );
  useEffect(() => () => queue.dispose(), [queue]);
  useEffect(() => {
    if (disabled) {
      queue.dispose();
      setRequested(null);
      setError(null);
    }
  }, [disabled, queue]);
  const events = state?.events ?? [];
  const eventId = requested ?? state?.requestedEventId ?? state?.appliedEventId;
  const position = Math.max(
    0,
    events.findIndex((event) => event.eventId === eventId),
  );
  useEffect(() => setDraft(eventId === null || eventId === undefined ? '' : String(eventId)), [eventId]);
  const select = (id: number, flush = false, target?: CaptureReplayApplyRequest['target']) => {
    if (disabled || !state || !events.some((event) => event.eventId === id)) return;
    setRequested(id);
    setError(null);
    queue.enqueue({ ...scope, bindingGeneration: state.generation, eventId: id, ...(target ? { target } : {}) }, flush);
  };
  const applying =
    requested !== null ||
    state?.phase === 'applying' ||
    (state?.requestedEventId != null && state.requestedEventId !== state.appliedEventId);

  return (
    <div
      className="capture-replay-content capture-replay-deck"
      role="group"
      aria-label={t('control.replay.controls')}
      aria-disabled={disabled}
    >
      <ReplayTarget state={state} eventId={eventId} applying={applying} disabled={disabled} select={select} />
      <div className="capture-event-controls">
        <IconButton
          size="sm"
          label={t('control.replay.previous')}
          disabled={disabled || position === 0}
          onClick={() => select(events[position - 1].eventId, true)}
        >
          <Chevron direction="left" />
        </IconButton>
        <label className="capture-event-input">
          <span>{t('control.replay.eventLabel')}</span>
          <Input
            inputSize="sm"
            aria-label={t('control.replay.eventId')}
            value={draft}
            disabled={disabled || !events.length}
            inputMode="numeric"
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              const value = /^\d+$/.test(draft.trim()) ? Number(draft) : NaN;
              if (events.some((event) => event.eventId === value)) {
                if (value !== eventId) select(value, true);
                else setDraft(String(eventId));
              } else setDraft(String(eventId ?? ''));
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === 'Escape') {
                event.stopPropagation();
                setDraft(String(eventId ?? ''));
              }
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
        </label>
        <IconButton
          size="sm"
          label={t('control.replay.next')}
          disabled={disabled || !events.length || position >= events.length - 1}
          onClick={() => select(events[position + 1].eventId, true)}
        >
          <Chevron />
        </IconButton>
      </div>
      <Slider
        className="capture-event-slider"
        min={0}
        max={Math.max(0, events.length - 1)}
        value={position}
        disabled={disabled || events.length < 2}
        aria-label={t('control.replay.eventSlider')}
        aria-valuetext={eventId != null ? t('control.replay.eventNumber', { id: eventId }) : t('control.replay.event')}
        onValueChange={(nextIndex) => select(events[nextIndex].eventId)}
        onPointerUp={() => queue.flush()}
        onKeyUp={(event) => {
          if (
            ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)
          )
            queue.flush();
        }}
      />
      {error ? (
        <InlineError detail={error}>{t('control.replay.applyFailed')}</InlineError>
      ) : applying ? (
        <div className="capture-replay-feedback" role="status">
          {t('control.replay.switching')}
        </div>
      ) : null}
      {state?.contextId && state.devicePresentation.status === 'unsupported' ? (
        <span className="capture-replay-device-note">{t('control.replay.remoteUnsupported')}</span>
      ) : state?.contextId && state.devicePresentation.status === 'unavailable' ? (
        <span className="capture-replay-device-note">{t('control.replay.remoteUnavailable')}</span>
      ) : null}
    </div>
  );
}
