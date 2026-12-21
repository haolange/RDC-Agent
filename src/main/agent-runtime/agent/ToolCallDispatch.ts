/**
 * ToolCallDispatch — runs the tool calls of one assistant message through the executor: only
 * consecutive concurrency-safe groups run in parallel, and every call emits start/update/end events. A call that is
 * not started still ends with its reason, so the work trace shows why instead of leaving it pending.
 */

import { errorCodeOf } from '@shared/errors/appError';
import { executeConcurrentToolGroups } from './ConcurrentToolScheduler';
import type { ToolExecutor } from './AgentLoop';
import type { EventStream } from '../core/EventStream';
import type { AgentLoopEvent, AssistantMessage, Message, ToolCallContent, ToolResultMessage } from '../core/types';
import type { RuntimePermissionState } from '@shared/types/runtimePermission';

/** 内层循环工具执行结果。 */
export interface ExecuteToolCallsResult {
  results: ToolResultMessage[];
}

function createToolCallFailure(
  toolCall: ToolCallContent,
  text: string,
  details?: Record<string, unknown>,
): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    content: [{ type: 'text', text }],
    isError: true,
    ...(details ? { details } : {}),
    timestamp: Date.now(),
  };
}

/**
 * 执行助手消息中的工具调用。
 * 只并发连续 isConcurrencySafe 组；缺省与 unsafe 一律串行。
 * maxToolConcurrency 不再决定分组，仅保留配置位。
 */
export async function executeToolCalls(
  assistantMessage: AssistantMessage,
  toolExecutor: ToolExecutor | undefined,
  stream: EventStream<AgentLoopEvent, Message[]>,
  _maxConcurrency?: number,
): Promise<ExecuteToolCallsResult> {
  const toolCalls = assistantMessage.content.filter((c): c is ToolCallContent => c.type === 'toolCall');
  const started = new Set<string>();
  const readOnly = (toolCall: ToolCallContent) => toolExecutor?.isReadOnlyCall?.(toolCall) === true;
  const endWithoutStart = (result: ToolResultMessage): ToolResultMessage => {
    stream.push({
      type: 'tool_execution_end',
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      result,
      durationMs: 0,
    });
    return result;
  };

  const executeOne = async (toolCall: ToolCallContent, index: number): Promise<ToolResultMessage> => {
    void index;
    let startTime: number | undefined;
    const onExecutionStart = (permissionState?: RuntimePermissionState) => {
      if (startTime !== undefined) return;
      startTime = Date.now();
      started.add(toolCall.id);
      stream.push({
        type: 'tool_execution_start',
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        args: toolCall.arguments,
        permissionState,
      });
    };

    let result: ToolResultMessage;
    if (toolExecutor) {
      try {
        result = await toolExecutor.execute(
          toolCall,
          stream.signal,
          (partial) => {
            stream.push({
              type: 'tool_execution_update',
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              partialResult: partial,
            });
          },
          onExecutionStart,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = errorCodeOf(err);
        result = createToolCallFailure(toolCall, `Error: ${message}`, code ? { code } : undefined);
      }
    } else {
      result = createToolCallFailure(toolCall, `Tool "${toolCall.name}" not available (no executor configured)`);
    }

    stream.push({
      type: 'tool_execution_end',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      result,
      durationMs: startTime === undefined ? 0 : Date.now() - startTime,
    });
    return result;
  };

  const results = await executeConcurrentToolGroups({
    calls: toolCalls,
    isSafe: (toolCall) => toolExecutor?.isConcurrencySafe?.(toolCall) === true,
    reserve: (group) => toolExecutor?.reserveDispatchBudget?.([...group]) ?? { ok: true },
    executeOne,
    createBudgetFailure: (toolCall, _index, limit) =>
      endWithoutStart(
        createToolCallFailure(toolCall, `POLICY_LIMIT_EXCEEDED: ${limit}; tool execution was not started.`, {
          code: 'POLICY_LIMIT_EXCEEDED',
          limit,
        }),
      ),
    createNotStarted: (toolCall, _index, reason) =>
      endWithoutStart(
        createToolCallFailure(toolCall, `TOOL_GROUP_NOT_STARTED: ${reason}`, {
          code: 'TOOL_GROUP_NOT_STARTED',
          reason,
        }),
      ),
    // Refused before it started (schema, permission, an unknown name) or read-only: it changed nothing.
    blocksLaterCalls: (toolCall, _index, result) =>
      result.isError === true && started.has(toolCall.id) && !readOnly(toolCall),
    runsAfterFailure: (toolCall) => readOnly(toolCall),
    label: (toolCall, index) => `${toolCall.name} (call ${index + 1} of this message)`,
    shouldStopAfterResult: (result) => toolExecutor?.shouldEndTurnAfterToolResult?.(result) === true,
    signal: stream.signal,
  });

  return { results };
}
