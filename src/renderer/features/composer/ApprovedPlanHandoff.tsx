import { HandoffActionRow } from '../../patterns/HandoffActionRow/HandoffActionRow';
import { useComposerSessionContextStore } from '../../stores/composerSessionContextStore';
import { usePlanReviewStore } from '../../stores/planReviewStore';
import { useI18n } from '../../i18n';

/** The approved handoff when the user has yet to send it. */
export function ApprovedPlanHandoff({ sessionId, disabled }: { sessionId?: string | null; disabled: boolean }) {
  const { t } = useI18n();
  const projection = usePlanReviewStore((state) => (sessionId ? state.bySession[sessionId] : undefined));
  const handoff = projection?.approvedHandoff;
  const queued = useComposerSessionContextStore((state) => !!state.handoffSuggestionRequest);

  if (!sessionId || !handoff) return null;
  const label = t('chat.approvedPlanReady');

  return (
    <section className="composer-approved-plan" aria-label={label}>
      <p className="composer-approved-plan__title">{label}</p>
      <HandoffActionRow
        options={[handoff]}
        disabled={disabled || queued}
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
    </section>
  );
}
