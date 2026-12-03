import { useConversationStore } from '../../stores/conversationStore';
import { isActiveSessionEvent } from '../../stores/sessionEventGate';
import { useSessionStore } from '../../stores/sessionStore';
import { useToolProgressStore } from '../../stores/toolProgressStore';
import { createConversationEventBatcher } from './conversationEventBatcher';
import { createConversationMessageAssembler } from './conversationMessageAssembler';
import type { ConversationStreamEvent } from '@shared/types/conversation';

import type { ElectronAPI } from '@shared/types/electron';

function resolveMessageSessionId(message: { sessionId?: string | null }): string | null {
  return message.sessionId ?? null;
}

export function subscribeConversation(electronAPI: ElectronAPI) {
  const conversationEventBatcher = createConversationEventBatcher({
    applyMessage: (event) => {
      const sessionId = resolveMessageSessionId(event.message) ?? event.sessionId;
      const terminal = event.type === 'message_completed' || event.type === 'message_errored';
      if (!isActiveSessionEvent(sessionId)) {
        if (sessionId) {
          useConversationStore.getState().upsertSessionMessages(sessionId, [event.message]);
          if (terminal) {
            useSessionStore
              .getState()
              .markSessionTurnTerminal(sessionId, event.turnId, event.type === 'message_completed');
          }
        }
        return;
      }
      const conversation = useConversationStore.getState();
      conversation.upsertConversationMessage(event.message);
      if (terminal) {
        useSessionStore.getState().markConversationTurnTerminal(event.turnId, event.type === 'message_completed');
      }
    },
  });

  const handleConversationEvent = (event: ConversationStreamEvent) => {
    if (!isActiveSessionEvent(event.sessionId)) {
      if (event.type === 'message_patched' || event.type === 'message_completed' || event.type === 'message_errored') {
        useConversationStore.getState().upsertSessionMessages(event.sessionId, [event.message]);
        if (event.type === 'message_completed' || event.type === 'message_errored') {
          useSessionStore
            .getState()
            .markSessionTurnTerminal(event.sessionId, event.turnId, event.type === 'message_completed');
        }
      }
      return;
    }

    const conversation = useConversationStore.getState();
    if (event.type === 'run_linked') {
      conversation.patchAssistantMessageByTurnId(event.turnId, { runId: event.runId });
      return;
    }
    if (event.type === 'agent_event') {
      useToolProgressStore.getState().apply(event.event);
      return;
    }
    conversationEventBatcher.handle(event);
  };

  // Streamed updates arrive as deltas; everything below handles the whole messages the assembler rebuilds.
  const assembler = createConversationMessageAssembler({
    requestSnapshot: (sessionId, messageId) => electronAPI.conversation.getMessageSnapshot(sessionId, messageId),
    deliver: handleConversationEvent,
  });
  const handleStreamEvent = (event: ConversationStreamEvent) => {
    const assembled = assembler.accept(event);
    if (assembled) handleConversationEvent(assembled);
  };
  electronAPI.conversation.onEvent(handleStreamEvent);

  return {
    disposeBatcher: () => {
      conversationEventBatcher.dispose();
      assembler.dispose();
    },
    unsubscribe: () => electronAPI.conversation.offEvent(handleStreamEvent),
  };
}
