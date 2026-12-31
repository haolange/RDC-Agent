/**
 * tool_script: the model writes a short program that calls tools and keeps their full results in the program; only what
 * it prints and returns reaches the model. The program runs sandboxed (workers/toolScriptWorker), and every call it
 * makes goes through the turn's own tool executor.
 */

import { runToolScript, type ToolScriptOutcome } from '../script/runToolScript';
import { toolFailure } from '../../../runtime/toolFailure';
import type { AgentTool } from '../../agent/AgentTool';
import type { RuntimeCaptureRecovery } from '../../orchestration/RuntimeCaptureRecovery';

interface RecoveredCall {
  toolCallId: string;
  recovery: RuntimeCaptureRecovery;
}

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

/**
 * A replay the host rebuilt during the script: the model has to know, whatever the script made of it. One the host
 * could not rebuild is still isolated when the script ends, and the executor reports that on the script's own result.
 */
function recoveryLines(recoveries: RecoveredCall[]): string[] {
  return recoveries.map(
    ({ toolCallId, recovery }) =>
      `Call ${toolCallId} left the replay unusable: ${JSON.stringify({ runtimeRecovery: recovery })}`,
  );
}

export const toolScriptTool: AgentTool<ToolScriptParams> = {
  name: 'tool_script',
  label: '工具脚本',
  description:
    'Run JavaScript (ES2023) that calls your tools. Use it instead of repeating a call: one script covers several events, resources, mips or files and returns only what you need from them. `code` is the body of an async function: use await and return. The only globals beyond standard built-ins are `tools.call(toolId, args)` and `print(...values)`; there is no filesystem, network, require, timers or fetch. `tools.call` resolves to { data, text, evidence }. Read `data`: for gpu it is the `data` object that describe documents in returns_raw, for project_map its result, for other tools null. `text` is the full tool result, `evidence` the { ref, hash } of the stored result when one was kept. A failed or denied call rejects with an Error carrying `code` and `message`. Describe a gpu operation whose result you have not seen before scripting it. Every call is permissioned and recorded like a direct one. You see only what is printed and returned, so print or return each finding once; images are not passed to the script. Limits: 200 calls, 8 at once, 30 s of script execution, 256 MiB.',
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
    const recoveries: RecoveredCall[] = [];
    const outcome = await runToolScript({
      code: params.code,
      signal,
      call: async (toolName, args, sequence) => {
        const nestedCallId = `${toolCallId}.${sequence}`;
        const reply = await nested({ parentToolCallId: toolCallId, toolCallId: nestedCallId, toolName, args }, signal);
        if (reply.runtimeRecovery?.status === 'rebuilt')
          recoveries.push({ toolCallId: nestedCallId, recovery: reply.runtimeRecovery });
        return reply;
      },
    });
    const text = [formatToolScriptResult(outcome), ...recoveryLines(recoveries)].join('\n');
    const content = [{ type: 'text' as const, text }];
    const details = {
      calls: outcome.calls,
      failedCalls: outcome.failedCalls,
      elapsedMs: outcome.elapsedMs,
      ...(outcome.failure?.line === undefined ? {} : { line: outcome.failure.line }),
    };
    return outcome.failure ? toolFailure(outcome.failure.code, content, details) : { content, details };
  },
};
