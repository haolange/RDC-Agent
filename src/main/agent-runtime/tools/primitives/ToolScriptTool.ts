/**
 * tool_script: the model writes a short program that calls tools and keeps their full results in the program; only what
 * it prints and returns reaches the model. The program runs sandboxed (workers/toolScriptWorker), and every call it
 * makes goes through the turn's own tool executor.
 */

import { runToolScript, type ToolScriptOutcome } from '../script/runToolScript';
import { toolFailure } from '../../../runtime/toolFailure';
import type { AgentTool } from '../../agent/AgentTool';

interface ToolScriptParams {
  code: string;
  description: string;
}

/** The facts the result closes with, on one line. */
function factsLine(outcome: ToolScriptOutcome): string {
  const calls = `${outcome.calls} tool call${outcome.calls === 1 ? '' : 's'}`;
  return `[${calls} · ${outcome.failedCalls} failed · ${(outcome.elapsedMs / 1000).toFixed(1)} s]`;
}

export function formatToolScriptResult(outcome: ToolScriptOutcome): string {
  const { failure, printed, returnJson, pendingAtEnd } = outcome;
  const parts: string[] = [];
  if (failure) {
    const where = failure.line === undefined ? '' : ` at line ${failure.line}`;
    parts.push(`Script failed${where}: ${failure.code}: ${failure.message.replace(`${failure.code}: `, '')}`);
  }
  if (printed.length) parts.push(printed.join('\n'));
  if (returnJson !== undefined) parts.push(`Return value:\n${returnJson}`);
  if (pendingAtEnd.length)
    parts.push(
      `${pendingAtEnd.length} call(s) were still running when the script ended (${pendingAtEnd.join(', ')}); they finished before this result, and the script did not see their outcome.`,
    );
  parts.push(factsLine(outcome));
  return parts.join('\n');
}

export const toolScriptTool: AgentTool<ToolScriptParams> = {
  name: 'tool_script',
  label: '工具脚本',
  description:
    'Run JavaScript (ES2023) that calls your tools. `code` is the body of an async function: use await and return. The only globals beyond standard built-ins are `tools.call(toolId, args)` and `print(...values)`; there is no filesystem, network, require, timers or fetch. `tools.call` resolves to { text, data, evidence }: `text` is the full tool result, `data` the structured native result for gpu and project_map (else null), `evidence` the { ref, hash } of the stored result when one was kept. A failed or denied call rejects with an Error carrying `code` and `message`. Every call is permissioned and recorded like a direct one. You see only what is printed and returned; images are not passed to the script. Limits: 200 calls, 8 at once, 30 s of script execution, 64 MiB.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['code', 'description'],
    properties: {
      code: { type: 'string', minLength: 1, description: 'Body of an async function.' },
      description: { type: 'string', minLength: 1, maxLength: 200, description: 'Purpose, shown to the user.' },
    },
  },
  spec: {
    isReadOnly: false,
    // It holds no resource claim of its own: the calls it makes take theirs.
    concurrency: 'orchestration-serial',
    isDestructive: false,
    sideEffect: 'none',
    category: 'system',
    requiresApproval: false,
    presentation: { keepErrorResults: true },
  },

  async execute(toolCallId, params, signal, _onUpdate, context) {
    const nested = context?.nestedToolCall;
    if (!nested) return toolFailure('TOOL_CONTEXT_MISSING', 'tool_script requires the turn tool executor.');
    const outcome = await runToolScript({
      code: params.code,
      signal,
      call: (toolName, args, sequence) =>
        nested({ parentToolCallId: toolCallId, toolCallId: `${toolCallId}.${sequence}`, toolName, args }, signal),
    });
    const content = [{ type: 'text' as const, text: formatToolScriptResult(outcome) }];
    const details = {
      calls: outcome.calls,
      failedCalls: outcome.failedCalls,
      elapsedMs: outcome.elapsedMs,
      ...(outcome.failure?.line === undefined ? {} : { line: outcome.failure.line }),
    };
    return outcome.failure ? toolFailure(outcome.failure.code, content, details) : { content, details };
  },
};
