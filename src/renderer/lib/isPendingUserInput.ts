import type { ConversationToolCall } from '@shared/types/conversation';

export function isPendingUserInput(call: ConversationToolCall): boolean {
  return (
    (call.status === 'pending' || call.status === 'running') &&
    !call.resultPreview &&
    call.toolName.trim().toLowerCase().replace(/[.-]/g, '_') === 'ask_user'
  );
}
