import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Textarea } from '../../ui/Textarea';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { FailureAlert } from '../../patterns/FailureAlert';
import { HandoffActionRow } from '../../patterns/HandoffActionRow/HandoffActionRow';
import { cancelPlanReview } from '../../services/planReviewService';
import { useElectronApi } from '../../hooks/useElectronApi';
import { ComposerModelEffortControl, type ComposerModelSaveState } from './ComposerModelEffortControl';
import { useComposerTurnControls } from './ComposerTurnControlsContext';
import { usePlanReviewSubmit, type PlanReviewContinuation } from './usePlanReviewSubmit';
import { type PendingPlanReviewRequest } from './planReviewRequestModel';
import type { SessionRecord } from '@shared/types/session';
import './composer-plan-review.css';

export const PlanReviewRequestPanel: React.FC<{
  request: PendingPlanReviewRequest;
  agentId: string;
  currentSession: SessionRecord | null;
  continuation: PlanReviewContinuation;
}> = ({ request, agentId, currentSession, continuation }) => {
  const { t, language } = useI18n();
  const api = useElectronApi();
  const submit = usePlanReviewSubmit(continuation);
  // Only a missing route holds the plan back; whether the model can run is main's answer when the plan is approved.
  const routeConfigured = useComposerTurnControls().capabilityState.status !== 'unconfigured';
  const [feedback, setFeedback] = useState('');
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const [multiline, setMultiline] = useState(false);
  useLayoutEffect(() => {
    const field = feedbackRef.current;
    if (!field) return;
    const measure = () =>
      setMultiline(field.clientHeight > Number.parseFloat(getComputedStyle(field).lineHeight) * 1.5);
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    measure();
    return () => observer.disconnect();
  }, []);
  const [modelSave, setModelSave] = useState<ComposerModelSaveState>({ saving: false });
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<{ reason: unknown } | null>(null);
  const canReject = feedback.trim().length > 0;

  const run = async (decision: Parameters<typeof submit>[1]) => {
    if (
      submitting.current ||
      modelSave.saving ||
      (decision.kind === 'approve' && (modelSave.error || !routeConfigured)) ||
      (decision.kind === 'reject' && !decision.feedback.trim())
    )
      return;
    submitting.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      await submit(request, decision);
    } catch (reason) {
      if (mounted.current) setError({ reason });
    } finally {
      submitting.current = false;
      if (mounted.current) setIsSubmitting(false);
    }
  };

  const stop = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      await cancelPlanReview(api, { sessionId: request.sessionId, reviewId: request.reviewId });
    } catch (reason) {
      if (mounted.current) setError({ reason });
    } finally {
      submitting.current = false;
      if (mounted.current) setIsSubmitting(false);
    }
  };

  return (
    <section className="composer-plan-review" data-testid="plan-review-request-panel" aria-busy={isSubmitting}>
      {/* The question on the left; the model the plan will run on and the stop on the right, one line between them. */}
      <div className="composer-plan-review__header">
        <h2 className="composer-plan-review__title">{t('chat.planReviewImplement')}</h2>
        <div className="composer-plan-review__header-actions">
          <ComposerModelEffortControl
            agentId={agentId}
            currentSession={currentSession}
            disabled={isSubmitting}
            onSaveStateChange={setModelSave}
          />
          <IconButton
            className="composer-plan-review__stop"
            size="sm"
            label={t('chat.planReviewStop')}
            data-tooltip={t('chat.planReviewStop')}
            disabled={isSubmitting}
            onClick={() => void stop()}
          >
            <Icon name="stop" size={16} />
          </IconButton>
        </div>
      </div>
      <div className="composer-plan-review__body">
        {request.planReview.verificationTarget === 'observed_evidence' &&
        (request.planReview.investigationMission === 'debugger' ||
          request.planReview.investigationMission === 'optimizer') ? (
          <p className="composer-plan-review__scope-note" role="note" data-testid="plan-review-scope-note">
            {t('chat.planReviewObservedEvidenceNote')}
          </p>
        ) : null}
        {request.planReview.requiredOutputs?.length ? (
          <div className="composer-plan-review__scope-note" role="note" data-testid="plan-review-required-outputs">
            <p className="composer-plan-review__note-lead">{t('chat.planReviewRequiredOutputs')}</p>
            <ul className="composer-plan-review__note-list">
              {request.planReview.requiredOutputs.map((output) => (
                <li key={output}>{output}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {request.planReview.independentReview ? (
          <p className="composer-plan-review__scope-note" role="note" data-testid="plan-review-independent-review">
            {t('chat.planReviewIndependentReview')}
          </p>
        ) : null}
        {request.planReview.deliverables?.length ? (
          <p className="composer-plan-review__scope-note" role="note" data-testid="plan-review-deliverables">
            {t('chat.planReviewDeliverables', {
              items: new Intl.ListFormat(language).format(
                request.planReview.deliverables.map((deliverable) => t(`chat.planReviewDeliverable.${deliverable}`)),
              ),
            })}
          </p>
        ) : null}
        <HandoffActionRow
          presentation="decisions"
          options={request.planReview.handoffOptions}
          disabled={isSubmitting || modelSave.saving || !!modelSave.error || !routeConfigured}
          onSelect={({ agent, label }) => void run({ kind: 'approve', handoff: { agent, label } })}
        />
        <div className={`composer-plan-review__revision${multiline ? ' is-multiline' : ''}`}>
          <Icon name="edit" size={16} />
          <Textarea
            ref={feedbackRef}
            aria-label={t('chat.planReviewFeedbackLabel')}
            className="composer-plan-review__feedback"
            chrome="plain"
            value={feedback}
            minRows={1}
            maxRows={5}
            disabled={isSubmitting || modelSave.saving}
            placeholder={t('chat.planReviewFeedbackPlaceholder')}
            onChange={(event) => setFeedback(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              event.preventDefault();
              if (canReject) void run({ kind: 'reject', feedback: feedback.trim() });
            }}
          />
          <IconButton
            type="button"
            size="sm"
            label={t('chat.planReviewReject')}
            disabled={isSubmitting || modelSave.saving || !canReject}
            onClick={() => void run({ kind: 'reject', feedback: feedback.trim() })}
          >
            <Icon name="arrow-up" size={16} />
          </IconButton>
        </div>
        {modelSave.error ? (
          <InlineError
            detail={modelSave.error}
            onRetry={modelSave.retry ?? undefined}
            retryLabel={t('composer.model.retrySave')}
          >
            {t('app.error.saveFailed')}
          </InlineError>
        ) : null}
        <span className="composer-transition-announcement" role="status">
          {isSubmitting ? t('composer.handoff.confirming') : ''}
        </span>
        {error ? <FailureAlert reason={error.reason} contextKey="app.error.actionFailed" /> : null}
        {routeConfigured ? null : (
          <p className="composer-transition-status" role="status">
            {t('composer.effort.capabilityUnconfigured')}
          </p>
        )}
      </div>
    </section>
  );
};
