import { describe, expect, it } from 'vitest';
import { EventStream } from '../core/EventStream';
import { toolFailure, toolResultMessage } from '../../runtime/toolFailure';
import { executeToolCalls } from './ToolCallDispatch';
import type { ToolExecutor } from './AgentLoop';
import type { AgentLoopEvent, AssistantMessage, Message, ToolCallContent, ToolResultMessage } from '../core/types';

const call = (id: string, name: string): ToolCallContent => ({ type: 'toolCall', id, name, arguments: {} });

function message(calls: ToolCallContent[]): AssistantMessage {
  return {
    role: 'assistant',
    content: calls,
    model: 'fixture',
    provider: 'fixture',
    stopReason: 'toolUse',
    timestamp: 0,
  } as AssistantMessage;
}

function result(toolCall: ToolCallContent, isError: boolean): ToolResultMessage {
  return toolResultMessage(
    toolCall,
    isError ? toolFailure('SUBAGENT_FAILED', 'failed') : { content: [{ type: 'text', text: 'ok' }] },
  );
}

/** `subagent` fails; `refused` decides whether it failed before it started (refused at admission) or while running. */
function executor(refused: boolean, ran: string[]): ToolExecutor {
  return {
    isReadOnlyCall: (toolCall) => toolCall.name === 'investigation_schema',
    execute: async (toolCall, _signal, _onUpdate, onExecutionStart) => {
      if (toolCall.name === 'subagent' && refused) return result(toolCall, true);
      onExecutionStart?.();
      ran.push(toolCall.id);
      return result(toolCall, toolCall.name === 'subagent');
    },
  };
}

async function dispatch(refused: boolean) {
  const ran: string[] = [];
  const stream = new EventStream<AgentLoopEvent, Message[]>(
    () => false,
    () => [],
  );
  const ended: string[] = [];
  void (async () => {
    for await (const event of stream) if (event.type === 'tool_execution_end') ended.push(event.toolCallId);
  })();
  const calls = [call('a', 'subagent'), call('b', 'investigation_write'), call('c', 'investigation_schema')];
  const { results } = await executeToolCalls(message(calls), executor(refused, ran), stream);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { ran, results, ended };
}

describe('executeToolCalls after a failed call in the same message', () => {
  it('runs the rest when the failed call was refused before it started', async () => {
    const { ran, results } = await dispatch(true);
    expect(ran).toEqual(['b', 'c']);
    expect(results.map((entry) => entry.isError)).toEqual([true, false, false]);
  });

  it('holds back only state-changing calls after a failure while running, and ends them with the reason', async () => {
    const { ran, results, ended } = await dispatch(false);
    expect(ran).toEqual(['a', 'c']);
    expect(results[1]?.content).toEqual([
      expect.objectContaining({ text: expect.stringMatching(/^TOOL_GROUP_NOT_STARTED: subagent \(call 1 of/u) }),
    ]);
    expect(ended).toEqual(expect.arrayContaining(['a', 'b', 'c']));
  });
});
