import { expect, it, vi } from 'vitest';
import { ConversationTurnSteering } from './ConversationTurnSteering';
import type { ConversationWorkTrace } from '@shared/types/conversation';

it('persists input on the active turn and delivers each provider request’s snapshot once', async () => {
  const controller = new AbortController();
  let trace: ConversationWorkTrace | undefined;
  const steering = new ConversationTurnSteering(
    controller.signal,
    () => trace,
    (next) => {
      trace = next;
    },
  );
  const background = { messages: [], commit: vi.fn(async () => undefined) };

  steering.accept('Inspect the shadow pass.');
  expect(steering.beforeAcceptingReply()).toBe(false);
  const first = steering.withPendingInput(background);
  expect(first.messages).toMatchObject([{ role: 'user', content: 'Inspect the shadow pass.' }]);

  steering.accept('Include the event number.');
  await first.commit?.();
  expect(trace!.blocks.map(({ status }) => status)).toEqual(['complete', 'pending']);
  expect(steering.beforeAcceptingReply()).toBe(false);

  const second = steering.withPendingInput(background);
  expect(second.messages).toMatchObject([{ role: 'user', content: 'Include the event number.' }]);
  await second.commit?.();
  expect(steering.withPendingInput(background)).toBe(background);
  expect(background.commit).toHaveBeenCalledTimes(2);
  expect(steering.beforeAcceptingReply()).toBe(true);
  expect(() => steering.accept('Send too late.')).toThrow('CONVERSATION_BUSY');
});
