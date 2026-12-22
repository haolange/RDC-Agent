import { describe, expect, it } from 'vitest';
import { toolFailure, toolResultMessage } from '../../runtime/toolFailure';
import { createToolRoundFingerprint, LoopProgressGuard } from './LoopProgressGuard';
import type { AssistantMessage, ToolDefinition, ToolResultMessage } from '../core/types';

function toolRound(args: Record<string, unknown> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id: `call-${Math.random()}`, name: 'task_list', arguments: args }],
    model: 'test-model',
    provider: 'test-provider',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function result(
  text = 'No tasks.',
  options: { isError?: boolean; details?: object; timestamp?: number } = {},
): ToolResultMessage {
  const call = { id: `call-${Math.random()}`, name: 'task_list' };
  const message = toolResultMessage(
    call,
    options.isError
      ? toolFailure('TOOL_EXECUTION_FAILED', text, options.details)
      : { content: [{ type: 'text', text }], details: options.details },
  );
  return { ...message, timestamp: options.timestamp ?? message.timestamp };
}

describe('LoopProgressGuard', () => {
  it('injects guidance after the second identical round and terminates after the third', () => {
    const guard = new LoopProgressGuard();
    expect(guard.observe(toolRound(), [result()], 4).action).toBe('continue');
    expect(guard.observe(toolRound(), [result()], 4)).toMatchObject({
      action: 'inject-guidance',
      consecutiveMatches: 2,
    });
    expect(guard.observe(toolRound(), [result()], 4)).toMatchObject({
      action: 'terminate',
      consecutiveMatches: 3,
    });
  });

  it.each([
    ['arguments', toolRound({ status: 'pending' }), result(), 4],
    ['result', toolRound(), result('1 task'), 4],
    ['outcome', toolRound(), result('No tasks.', { isError: true }), 4],
    ['runtime revision', toolRound(), result(), 5],
  ])('resets when %s changes', (_label, changedRound, changedResult, revision) => {
    const guard = new LoopProgressGuard();
    guard.observe(toolRound(), [result()], 4);
    guard.observe(toolRound(), [result()], 4);
    expect(guard.observe(changedRound, [changedResult], revision)).toMatchObject({
      action: 'continue',
      consecutiveMatches: 1,
    });
  });

  it('ignores call ids and volatile timing metadata while retaining semantic details', () => {
    const first = createToolRoundFingerprint(
      toolRound({ filter: 'all' }),
      [
        result('No   tasks.\n', {
          timestamp: 1,
          details: { count: 0, durationMs: 12, updatedAt: 100 },
        }),
      ],
      2,
    );
    const second = createToolRoundFingerprint(
      toolRound({ filter: 'all' }),
      [
        result('No tasks.', {
          timestamp: 999,
          details: { count: 0, durationMs: 88, updatedAt: 900 },
        }),
      ],
      2,
    );
    expect(second).toBe(first);
  });

  it('exempts only rounds whose calls are all known and explicitly pollable, then resets matching state', () => {
    const guard = new LoopProgressGuard();
    const pollableDefinition: ToolDefinition = {
      name: 'task_list',
      description: 'List tasks',
      parameters: { type: 'object' },
      pollable: true,
    };

    expect(guard.observe(toolRound(), [result()], 4, [pollableDefinition])).toMatchObject({
      action: 'continue',
      consecutiveMatches: 0,
    });
    expect(guard.observe(toolRound(), [result()], 4, [pollableDefinition])).toMatchObject({
      action: 'continue',
      consecutiveMatches: 0,
    });

    // A missing definition is not treated as pollable and starts a normal guard round.
    expect(guard.observe(toolRound(), [result()], 4)).toMatchObject({
      action: 'continue',
      consecutiveMatches: 1,
    });
  });
});
