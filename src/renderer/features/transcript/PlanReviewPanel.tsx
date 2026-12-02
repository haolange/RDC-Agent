import React, { useEffect, useRef } from 'react';
import { useI18n } from '../../i18n';
import { useProjectStore } from '../../stores/projectStore';
import { Button } from '../../ui/Button';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { InlineError } from '../../ui/InlineError';
import { FailureAlert } from '../../patterns/FailureAlert';
import { usePlanReviewStore } from '../../stores/planReviewStore';
import { reopenPlanReview } from '../../services/planReviewService';
import { useElectronApi } from '../../hooks/useElectronApi';
import { usePlanDocumentCommands } from './PlanDocumentActions';
import { PlanDocumentBody, usePlanDocument } from './PlanDocument';
import type { ConversationPlanReview } from '@shared/types/planReview';

export const PlanReviewPanel: React.FC<{
  open: boolean;
  onExited: () => void;
  plan: ConversationPlanReview;
  onClose: () => void;
}> = ({ open, onExited, plan, onClose }) => {
  const { t } = useI18n();
  const api = useElectronApi();
  const sessionId = useProjectStore((state) => state.currentSessionId);
  const projection = usePlanReviewStore((state) => (sessionId ? state.bySession[sessionId] : undefined));
  const canReopen =
    projection?.recoverable?.planId === plan.planId && projection.recoverable.revision === plan.revision;
  const initialSession = useRef(sessionId);
  // The panel belongs to the session it opened in; switching away closes it.
  const ownSession = Boolean(sessionId) && initialSession.current === sessionId;
  useEffect(() => {
    if (!ownSession) onClose();
  }, [ownSession, onClose]);
  const document = usePlanDocument(plan, ownSession ? sessionId : null);
  const { markdown, loading } = document;
  const request = sessionId
    ? {
        sessionId,
        planId: plan.planId,
        revision: plan.revision,
        uri: plan.uri,
        expectedHash: plan.hash,
      }
    : null;
  const commands = usePlanDocumentCommands(request, markdown, loading);
  const failure = commands.failure ?? document.error;
  return (
    <ReadingSheet
      dataTestId="plan-review-panel"
      title={plan.title}
      meta={t('chat.planReviewRevision', { revision: plan.revision })}
      closeLabel={t('chat.planReviewClose')}
      open={open}
      onClose={onClose}
      onExited={onExited}
      actions={
        <>
          {canReopen ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={commands.busy || loading || request === null}
              onClick={() => {
                if (request === null) return;
                void commands.run(async () => {
                  const restored = await reopenPlanReview(api, request);
                  usePlanReviewStore.getState().accept(restored);
                  onClose();
                  return true;
                }, t('chat.planReviewReopened'));
              }}
            >
              {t('chat.planReviewReopen')}
            </Button>
          ) : null}
          {commands.buttons}
        </>
      }
      status={
        commands.notice || failure || projection?.error ? (
          <>
            {commands.notice ? (
              <p className="plan-document-actions__notice" role="status">
                {commands.notice}
              </p>
            ) : null}
            {failure ? (
              <FailureAlert reason={failure} contextKey="app.error.actionFailed" />
            ) : projection?.error ? (
              <InlineError detail={projection.error}>{t('app.error.actionFailed')}</InlineError>
            ) : null}
          </>
        ) : undefined
      }
    >
      <PlanDocumentBody document={document} />
    </ReadingSheet>
  );
};
