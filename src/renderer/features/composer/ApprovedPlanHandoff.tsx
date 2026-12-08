import { useState } from 'react';
import { HandoffActionRow } from '../../patterns/HandoffActionRow/HandoffActionRow';
import { useComposerSessionContextStore } from '../../stores/composerSessionContextStore';
import { usePlanReviewStore } from '../../stores/planReviewStore';
import { useI18n } from '../../i18n';
import { Button } from '../../ui/Button';

/** An explicit continuation or explicit exit of an active approved plan for the current session. */
export function ApprovedPlanHandoff({ sessionId, disabled }: { sessionId?: string | null; disabled: boolean }) {
  const { t } = useI18n();
  const [closing, setClosing] = useState(false);
  const projection = usePlanReviewStore((state) => (sessionId ? state.bySession[sessionId] : undefined));
  const handoff = projection?.approvedHandoff;
  const activePlan = projection?.activeApprovedPlan;
  const queued = useComposerSessionContextStore((state) => !!state.handoffSuggestionRequest);

  if (!sessionId || (!handoff && !activePlan)) return null;

  const closePlan = async () => {
    if (closing) return;
    setClosing(true);
    try {
      await usePlanReviewStore.getState().closeApprovedPlan(sessionId);
    } finally {
      setClosing(false);
    }
  };

  const label = handoff ? t('chat.approvedPlanReady') : t('chat.approvedPlanActive', { title: activePlan!.planTitle });

  return (
    <section className="composer-approved-plan" aria-label={label}>
      <p className="composer-approved-plan__title">{label}</p>
      <div className="composer-approved-plan__actions">
        {handoff ? (
          <HandoffActionRow
            options={[handoff]}
            disabled={disabled || queued || closing}
            onSelect={() => {
              useComposerSessionContextStore.getState().queueHandoffSuggestion({
                sessionId,
                agentId: handoff.agent,
                label: handoff.label,
                prompt: handoff.prompt,
                send: handoff.send,
                approvedPlan: { planId: handoff.planId, revision: handoff.revision, hash: handoff.planHash },
              });
            }}
          />
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          disabled={closing}
          data-testid="close-approved-plan"
          onClick={() => void closePlan()}
        >
          {t('chat.closeApprovedPlan')}
        </Button>
      </div>
    </section>
  );
}
