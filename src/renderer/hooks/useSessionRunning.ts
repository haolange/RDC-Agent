import { useConversationStore } from '../stores/conversationStore';
import { hasReplyInFlight } from '../stores/conversationStoreModel';
import { useProjectStore } from '../stores/projectStore';

/**
 * Whether a session has a reply in flight: reads the active session live, or background sessions from their cached
 * slice kept current by conversation events.
 */
export function useSessionRunning(sessionId: string): boolean {
  const openSessionId = useProjectStore((state) => state.currentSessionId);
  return useConversationStore((state) =>
    openSessionId === sessionId
      ? hasReplyInFlight(state.allConversationMessages)
      : hasReplyInFlight(state.bySessionId[sessionId]?.allConversationMessages ?? []),
  );
}
