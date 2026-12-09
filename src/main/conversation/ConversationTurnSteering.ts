import { AppError } from '@shared/errors/appError';
import { generateEventId, nowMs } from '@shared/utils/id';
import { upsertWorkBlock } from '../agent-runtime/workTrace/ConversationWorkTrace';
import type { ConversationWorkTrace } from '@shared/types/conversation';
import type { AgentLoopConfig } from '../agent-runtime/agent/AgentLoop';
import type { Message } from '../agent-runtime/core/types';

export class ConversationTurnSteering {
  private open = true;

  constructor(
    private readonly signal: AbortSignal,
    private readonly readTrace: () => ConversationWorkTrace | null | undefined,
    private readonly commitTrace: (trace: ConversationWorkTrace) => void,
  ) {}

  accept(content: string): void {
    if (!this.open || this.signal.aborted) {
      throw new AppError('CONVERSATION_BUSY', 'This turn is settling and can no longer receive input.');
    }
    this.commitTrace(
      upsertWorkBlock(this.readTrace(), generateEventId('steer'), {
        kind: 'user_steering',
        title: 'User input',
        status: 'pending',
        summary: content,
      }),
    );
  }

  private pending() {
    return (this.readTrace()?.blocks ?? []).filter(
      (block) => block.kind === 'user_steering' && block.status === 'pending',
    );
  }

  beforeAcceptingReply(settle = true): boolean {
    if (this.pending().length) return false;
    if (settle) this.open = false;
    return true;
  }

  withPendingInput(background: Awaited<ReturnType<NonNullable<AgentLoopConfig['beforeRequestMessages']>>>) {
    const pending = this.pending();
    if (!pending.length) return background;
    const messages: Message[] = pending.map((block) => ({
      role: 'user',
      content: block.summary!,
      timestamp: block.startedAt,
    }));
    return {
      ...background,
      messages: [...background.messages, ...messages],
      commit: async () => {
        await background.commit?.();
        const trace = pending.reduce(
          (current, block) => upsertWorkBlock(current, block.id, { status: 'complete', completedAt: nowMs() }),
          this.readTrace()!,
        );
        this.commitTrace(trace);
      },
    };
  }
}
