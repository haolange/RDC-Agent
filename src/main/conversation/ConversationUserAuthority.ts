import {
  isHumanUserMessage,
  listEligibleUserOverrideMessages,
} from '../agent-runtime/orchestration/userOverridePolicy';
import { approvedExecutionOfferForAgent } from '../sessions/run/handoffSkills';
import { conversationHistoryStore } from '../sessions/store/sessionStores';
import type { AgentRole } from '@shared/types/agent';
import type { ConversationMessage } from '@shared/types/conversation';

function interjections(message: ConversationMessage, includePending = false): ConversationMessage[] {
  return (message.workTrace?.blocks ?? []).flatMap((block) =>
    block.kind === 'user_steering' && (block.status === 'complete' || (includePending && block.status === 'pending'))
      ? [
          {
            id: block.id,
            role: 'user',
            inputSource: 'person',
            turnId: message.turnId,
            sessionId: message.sessionId,
            projectId: message.projectId,
            createdAt: block.startedAt,
            content: block.summary!,
          },
        ]
      : [],
  );
}

export function createConversationUserAuthority(input: {
  userMessage: ConversationMessage;
  visibleTurnIds: readonly string[];
  agentId: AgentRole;
  currentAssistant: () => ConversationMessage;
}) {
  const { userMessage, agentId, currentAssistant } = input;
  const sessionId = userMessage.sessionId;
  const visibleTurnIds = new Set(input.visibleTurnIds);
  const history = sessionId
    ? conversationHistoryStore
        .readConversationHistory(sessionId)
        .filter((message) => message.turnId !== userMessage.turnId && visibleTurnIds.has(message.turnId))
    : [];
  const priorHumanMessages = history.flatMap((message) =>
    message.role === 'assistant' ? interjections(message) : isHumanUserMessage(message) ? [message] : [],
  );
  const eligible = (includePending?: boolean) =>
    listEligibleUserOverrideMessages({
      history: [...priorHumanMessages, ...interjections(currentAssistant(), includePending)],
      currentUserMessage: userMessage,
      visibleTurnIds,
      approvedAt: sessionId ? approvedExecutionOfferForAgent(sessionId, agentId)?.approvedAt : undefined,
    });
  return {
    reviewUserMessages: () =>
      [
        ...priorHumanMessages,
        ...(isHumanUserMessage(userMessage) ? [userMessage] : []),
        ...interjections(currentAssistant()),
      ].map((message) => message.content),
    eligibleUserOverrideMessages: (includePending?: boolean) =>
      eligible(includePending).map(({ userMessageId, excerpt, createdAt }) => ({ userMessageId, excerpt, createdAt })),
    verifyUserOverrideMessage: (userMessageId: string) =>
      eligible().find((item) => item.userMessageId === userMessageId)?.content ?? null,
  };
}
