import { useMemo } from 'react';
import { useConversationStore } from '../../stores/conversationStore';
import { usePlanReviewStore } from '../../stores/planReviewStore';
import { useProjectStore } from '../../stores/projectStore';
import { resolveComposerPendingRequest } from './pendingRequestSelection';

export function useComposerPendingRequest() {
  const messages = useConversationStore((state) => state.conversationMessages);
  const sessionId = useProjectStore((state) => state.currentSessionId);
  const projection = usePlanReviewStore((state) => (sessionId ? state.bySession[sessionId] : null));
  return useMemo(() => {
    const plan = projection?.approvedHandoff?.send
      ? { sessionId: projection.sessionId, approvedHandoff: projection.approvedHandoff, error: projection.error }
      : projection?.review;
    return resolveComposerPendingRequest(messages, plan);
  }, [messages, projection]);
}
