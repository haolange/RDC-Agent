/**
 * A tool call one tool makes on behalf of the model (tool_script). It takes the same path as a call the model makes:
 * the executor's admission, permission, claims, budget, evidence and hooks, and the same events, marked with the
 * calling call so the work process shows it underneath. Only its result differs: the caller gets it whole, and the
 * calling call's result message records it for host checks.
 */

import { createHash } from 'node:crypto';
import { buildSharedAgentEvent, translateCoreToSharedAgentEvent } from '../AgentEventBridge';
import { toolFailure, toolFailureOf, toolResultMessage } from '../../runtime/toolFailure';
import { normalizeToolName } from './RuntimeToolPolicy';
import type { ToolExecutorScope } from './ToolCallAdmission';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { AgentTool, AgentToolResult, NestedToolOutcome, NestedToolRequest } from '../agent/AgentTool';
import type { AgentLoopEvent, NestedToolExchange, ToolCallContent, ToolResultMessage } from '../core/types';
import type { ToolExecutor } from '../agent/AgentLoop';

/**
 * Whether a program may call the tool: not one that asks the user, submits a plan, delegates, waits on or settles
 * work, or changes which tools exist, and not another orchestrator such as tool_script itself.
 */
export function isProgramCallable({ spec }: Pick<AgentTool, 'spec'>): boolean {
  return (
    !spec.interaction &&
    !spec.dispatchesSubagent &&
    !spec.activatesDeferredTools &&
    spec.category !== 'task' &&
    spec.concurrency !== 'orchestration-serial' &&
    spec.concurrency !== 'orchestration-parallel'
  );
}

export type ObservedToolExecute = (
  toolCall: ToolCallContent,
  signal: AbortSignal | undefined,
  onUpdate: Parameters<ToolExecutor['execute']>[2],
  onExecutionStart: Parameters<ToolExecutor['execute']>[3],
  onRawResult: (result: AgentToolResult) => void,
) => Promise<ToolResultMessage>;

/** Nested events reach the same sink as the turn's own, and stop with it once the turn is no longer live. */
function nestedEventSink(scope: ToolExecutorScope, activeTurns: ActiveTurnLookup) {
  const { runtimeContext, sessionId } = scope;
  const turn = activeTurns.getActiveTurn(runtimeContext?.sessionId ?? sessionId);
  const generation = turn?.generation;
  const context = runtimeContext?.eventContext;
  const onEvent = runtimeContext?.onEvent;
  if (!context || !onEvent) return null;
  const live = () => !turn || turn.isLive(generation!);
  return {
    requested: (request: NestedToolRequest, toolName: string) => {
      if (live())
        onEvent(
          buildSharedAgentEvent(
            'tool.nested_requested',
            {
              toolCallId: request.toolCallId,
              parentToolCallId: request.parentToolCallId,
              toolName,
              args: request.args,
            },
            context,
          ),
        );
    },
    loop: (event: AgentLoopEvent) => {
      const shared = live() ? translateCoreToSharedAgentEvent(event, context) : null;
      if (shared) onEvent(shared);
    },
  };
}

const textOf = (content: AgentToolResult['content']): string =>
  content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');

function evidenceOf(message: ToolResultMessage): { ref: string; hash: string } | null {
  const details = message.details as
    | { artifactized?: boolean; ref?: string; hash?: string; evidenceArtifact?: { ref: string; hash: string } }
    | undefined;
  if (details?.evidenceArtifact) return { ref: details.evidenceArtifact.ref, hash: details.evidenceArtifact.hash };
  return details?.artifactized && details.ref && details.hash ? { ref: details.ref, hash: details.hash } : null;
}

function outcomeOf(message: ToolResultMessage, raw: AgentToolResult | undefined): NestedToolOutcome {
  const { runtimeRecovery } = (message.details ?? {}) as Pick<NestedToolOutcome, 'runtimeRecovery'>;
  // The recovery followed the tool's own result, so only the message has it.
  const recovery = raw && runtimeRecovery ? [{ type: 'text' as const, text: JSON.stringify({ runtimeRecovery }) }] : [];
  const text = textOf([...(raw?.content ?? message.content), ...recovery]);
  if (message.isError) {
    const { code } = message.details as { code: Extract<NestedToolOutcome, { ok: false }>['code'] };
    return { ok: false, code, message: text, runtimeRecovery };
  }
  return {
    ok: true,
    value: { text, data: raw?.structuredData ?? null, evidence: evidenceOf(message) },
    runtimeRecovery,
  };
}

/** The record keeps an image's identity, not its bytes: scripts are not passed images and no check reads them. */
const withoutImageBytes = (result: ToolResultMessage): ToolResultMessage => ({
  ...result,
  content: result.content.map((block) =>
    block.type === 'image'
      ? {
          type: 'text' as const,
          text: `[image ${block.mimeType} sha256:${createHash('sha256').update(block.data).digest('hex')}]`,
        }
      : block,
  ),
});

/** Put the calls made inside a tool call on its result message, where host checks read them. */
export function attachNestedExchanges(
  scope: ToolExecutorScope,
  toolCallId: string,
  result: ToolResultMessage,
): ToolResultMessage {
  const nestedExchanges = scope.nestedExchanges.get(toolCallId);
  if (!nestedExchanges) return result;
  scope.nestedExchanges.delete(toolCallId);
  return { ...result, nestedExchanges };
}

function recordExchange(scope: ToolExecutorScope, parentToolCallId: string, exchange: NestedToolExchange): void {
  const recorded = scope.nestedExchanges.get(parentToolCallId) ?? [];
  recorded.push({ call: exchange.call, result: withoutImageBytes(exchange.result) });
  scope.nestedExchanges.set(parentToolCallId, recorded);
}

export async function runNestedToolCall(input: {
  scope: ToolExecutorScope;
  activeTurns: ActiveTurnLookup;
  request: NestedToolRequest;
  signal: AbortSignal | undefined;
  execute: ObservedToolExecute;
}): Promise<NestedToolOutcome> {
  const { scope, request, signal } = input;
  const toolName = normalizeToolName(request.toolName);
  const toolCall: ToolCallContent = {
    type: 'toolCall',
    id: request.toolCallId,
    name: toolName,
    arguments: request.args,
  };
  const events = nestedEventSink(scope, input.activeTurns);
  events?.requested(request, toolName);
  let startedAt: number | undefined;
  let raw: AgentToolResult | undefined;
  let message: ToolResultMessage;
  const tool = scope.tools.get(toolName);
  if (tool && !isProgramCallable(tool)) {
    message = toolResultMessage(
      toolCall,
      toolFailure(
        'TOOL_SCRIPT_TOOL_FORBIDDEN',
        `TOOL_SCRIPT_TOOL_FORBIDDEN: "${toolName}" asks, delegates or orchestrates; call it directly, not from a script.`,
      ),
    );
  } else {
    try {
      message = await input.execute(
        toolCall,
        signal,
        (partialResult) =>
          events?.loop({ type: 'tool_execution_update', toolCallId: toolCall.id, toolName, partialResult }),
        (permissionState) => {
          if (startedAt !== undefined) return;
          startedAt = Date.now();
          events?.loop({
            type: 'tool_execution_start',
            toolCallId: toolCall.id,
            toolName,
            args: toolCall.arguments,
            permissionState,
          });
        },
        (result) => {
          raw = result;
        },
      );
    } catch (error) {
      message = toolResultMessage(toolCall, toolFailureOf(error));
    }
  }
  events?.loop({
    type: 'tool_execution_end',
    toolCallId: toolCall.id,
    toolName,
    result: message,
    durationMs: startedAt === undefined ? 0 : Date.now() - startedAt,
  });
  recordExchange(scope, request.parentToolCallId, { call: toolCall, result: message });
  return outcomeOf(message, raw);
}
