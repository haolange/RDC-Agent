import React, { useState } from 'react';
import { useI18n } from '../../i18n';
import { useAppSettingsStore } from '../../stores/appSettingsStore';
import { useCurrentSessionView } from '../../stores/sessionRecordStore';
import { useComposerAgentId } from '../../hooks/useComposerAgentId';
import { useComposerEffectiveModel } from '../../hooks/useComposerEffectiveModel';
import { useModelDisplayLabel } from '../../hooks/useModelDisplayLabel';
import { errorDetail } from '../../lib/errorDetail';
import { UserMessageEditForm } from './UserMessageEditForm';
import { useUserMessageRewrite } from './useUserMessageRewrite';
import type { ConversationMessage } from '@shared/types/conversation';

interface UserBubbleEditorProps {
  message: ConversationMessage;
  initialDraft: string;
  initialError?: string;
  onCancel: () => void;
  onError: (draft: string, errorMessage: string) => void;
}

/** Mounted only while editing a user message so historical bubbles avoid subscribing to composer state. */
export const UserBubbleEditor: React.FC<UserBubbleEditorProps> = ({
  message,
  initialDraft,
  initialError = '',
  onCancel,
  onError,
}) => {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initialDraft);
  const [editError, setEditError] = useState(initialError);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const rewriteMessage = useUserMessageRewrite(message);
  const selectedAgentId = useComposerAgentId();
  const agentDefinitions = useAppSettingsStore((state) => state.settings.agents.definitions);
  const selectedAgent = agentDefinitions.find((agent) => agent.id === selectedAgentId);
  const currentSession = useCurrentSessionView();
  const { effective } = useComposerEffectiveModel(selectedAgentId, currentSession);
  const modelLabel = useModelDisplayLabel(effective?.providerId, effective?.modelId);
  const executionPreview = t('chat.rewriteWillUse', {
    agent: selectedAgent?.name ?? selectedAgentId,
    model: modelLabel ?? t('chat.rewriteModelUnknown'),
  });

  const submitEdit = async () => {
    const nextContent = draft.trim();
    if (!nextContent || isSubmitting) return;
    setIsSubmitting(true);
    setEditError('');
    try {
      await rewriteMessage(nextContent);
    } catch (error) {
      onError(nextContent, errorDetail(error));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <UserMessageEditForm
      value={draft}
      error={editError}
      submitting={isSubmitting}
      executionPreview={executionPreview}
      onChange={setDraft}
      onCancel={onCancel}
      onSubmit={() => void submitEdit()}
    />
  );
};
