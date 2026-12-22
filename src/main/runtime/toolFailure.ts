/**
 * Every failed tool result is built here, so each carries the registered code that says why. Readers (the work trace,
 * the compaction facts, the session profile, the verdict replay) take that code and never read the text for it.
 */

import { errorCodeOf } from '@shared/errors/appError';
import type { ErrorCode } from '@shared/errors/errorCodes';
import type { AgentToolFailure, AgentToolResult } from '../agent-runtime/agent/AgentTool';
import type { ToolResultMessage } from '../agent-runtime/core/types';
import type { ProcessExitReason } from './ProcessSupervisor';

/** A failed result: its code, what the model reads, and whatever else the tool records beside them. */
export function toolFailure(
  code: ErrorCode,
  content: string | AgentToolResult['content'],
  details?: object,
): AgentToolFailure {
  return {
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    isError: true,
    details: { ...details, code },
  };
}

/** What each file-system errno means to the caller. A read or write on an open file names no path, only the errno. */
const FILE_ERRNO_CODES: Readonly<Record<string, ErrorCode>> = {
  ENOENT: 'FILE_NOT_FOUND',
  ENOTDIR: 'FILE_NOT_FOUND',
  EEXIST: 'FILE_ALREADY_EXISTS',
  EISDIR: 'FILE_NOT_REGULAR',
  EACCES: 'FILE_ACCESS_FAILED',
  EBUSY: 'FILE_ACCESS_FAILED',
  EIO: 'FILE_ACCESS_FAILED',
  EMFILE: 'FILE_ACCESS_FAILED',
  ENFILE: 'FILE_ACCESS_FAILED',
  ENOSPC: 'FILE_ACCESS_FAILED',
  EPERM: 'FILE_ACCESS_FAILED',
  EROFS: 'FILE_ACCESS_FAILED',
};

/** The code of a Node system error: a program that could not start, or a file operation. */
function systemErrorCode(error: NodeJS.ErrnoException): ErrorCode | undefined {
  if (error.syscall?.startsWith('spawn')) return 'PROCESS_START_FAILED';
  return error.code === undefined ? undefined : FILE_ERRNO_CODES[error.code];
}

/** The code of a thrown failure: its own, a cancellation, a system error's, or the general execution failure. */
export function toolErrorCode(error: unknown): ErrorCode {
  const own = errorCodeOf(error);
  if (own) return own;
  if (!(error instanceof Error)) return 'TOOL_EXECUTION_FAILED';
  if (error.name === 'AbortError') return 'TOOL_CANCELLED';
  return systemErrorCode(error) ?? 'TOOL_EXECUTION_FAILED';
}

/** The same outcome presented with other content and details; a failure keeps its code. */
export function rewriteToolResult(
  result: AgentToolResult,
  content: AgentToolResult['content'],
  details: Record<string, unknown>,
): AgentToolResult {
  return result.isError === true ? toolFailure(result.details.code, content, details) : { content, details };
}

/** A thrown failure as a tool result, keeping its message as the text. */
export function toolFailureOf(error: unknown, details?: object): AgentToolFailure {
  return toolFailure(toolErrorCode(error), error instanceof Error ? error.message : String(error), details);
}

/** Why a supervised process did not succeed; `failed` is the tool's own code for a program that ran and failed. */
export function processFailureCode(reason: ProcessExitReason, failed: ErrorCode): ErrorCode {
  if (reason === 'timeout') return 'TOOL_TIMEOUT';
  if (reason === 'abort') return 'TOOL_CANCELLED';
  if (reason === 'spawn_failed') return 'PROCESS_START_FAILED';
  if (reason === 'unconfirmed_orphan') return 'PROCESS_EXIT_UNCONFIRMED';
  return failed;
}

/** The code a recorded result names, null when it did not fail; a record written before results carried one is UNCODED. */
export function recordedFailureCode(message: ToolResultMessage): string | null {
  if (!message.isError) return null;
  const code = (message.details as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code ? code : 'UNCODED';
}

/** A tool's result as the message the turn records for its call. */
export function toolResultMessage(call: { id: string; name: string }, result: AgentToolResult): ToolResultMessage {
  const message = {
    role: 'toolResult' as const,
    toolCallId: call.id,
    toolName: call.name,
    content: result.content,
    timestamp: Date.now(),
  };
  return result.isError === true
    ? { ...message, isError: true, details: result.details }
    : { ...message, isError: false, ...(result.details === undefined ? {} : { details: result.details }) };
}
