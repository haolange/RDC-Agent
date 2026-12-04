import { z } from 'zod';
import { charsToTokens } from '@shared/utils/tokens';
import { extractFirstErrorCodeToken } from '@shared/utils/errorCodeToken';
import type { CaptureReadiness } from '@shared/types/captureReplay';
import type { AgentMessage, ToolResultMessage } from '../core/types';
import type { TaskRecord } from '../tasks/TaskContracts';

/** Maximum token budget reserved for host-injected compaction facts. */
export const HOST_FACTS_MAX_TOKENS = 2000;
const FAILURE_ENTRIES_LIMIT = 20;

export interface CompactionCaptureHostFacts {
  contextId: string | null;
  replaySessionId: string | null;
  inputId: string | null;
  signedEntryInputId: string | null;
  signedEntryContextId: string | null;
  matchesSignedEntry: boolean;
  readiness: CaptureReadiness;
  failureCodes?: string[];
}

export interface BuildCompactionHostFactsInput {
  tasks: readonly TaskRecord[];
  capture: CompactionCaptureHostFacts | null;
  journalMessages: readonly AgentMessage[];
  estimateTokens?: (text: string) => number;
}

interface FailureAggregate {
  toolName: string;
  code: string;
  exit: string;
  count: number;
  firstIndex: number;
  lastIndex: number;
}

const ToolResultRuntimeRecoverySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('rebuilt') }),
  z.object({
    status: z.literal('blocked'),
    code: z.string().min(1),
    exit: z.enum(['agent-recover', 'ask-user', 'restart']),
  }),
]);

const ToolResultDetailsRecoverySchema = z.object({
  runtimeRecovery: ToolResultRuntimeRecoverySchema,
});

function truncateSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3))}...`;
}

function readToolResultText(message: ToolResultMessage): string {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function extractToolFailure(message: ToolResultMessage): { code: string; exit: string } | null {
  const parsed = ToolResultDetailsRecoverySchema.safeParse(message.details);
  if (parsed.success && parsed.data.runtimeRecovery.status === 'blocked') {
    return { code: parsed.data.runtimeRecovery.code, exit: parsed.data.runtimeRecovery.exit };
  }
  if (!message.isError) return null;
  const token = extractFirstErrorCodeToken(readToolResultText(message));
  return { code: token ?? 'UNCODED', exit: '-' };
}

function isToolResultMessage(message: AgentMessage): message is ToolResultMessage {
  return (
    message.role === 'toolResult' && 'toolName' in message && 'isError' in message && Array.isArray(message.content)
  );
}

function collectToolFailures(journalMessages: readonly AgentMessage[]): FailureAggregate[] {
  const map = new Map<string, FailureAggregate>();
  journalMessages.forEach((message, index) => {
    if (!isToolResultMessage(message)) return;
    const failure = extractToolFailure(message);
    if (!failure) return;
    const key = `${message.toolName}\u0000${failure.code}\u0000${failure.exit}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastIndex = index;
      return;
    }
    map.set(key, {
      toolName: message.toolName,
      code: failure.code,
      exit: failure.exit,
      count: 1,
      firstIndex: index,
      lastIndex: index,
    });
  });
  return [...map.values()].sort((a, b) => a.lastIndex - b.lastIndex).slice(-FAILURE_ENTRIES_LIMIT);
}

function formatTaskLine(task: TaskRecord): string {
  const reason = task.statusReason ? ` | ${truncateSingleLine(task.statusReason, 120)}` : '';
  return `- ${task.id} | ${truncateSingleLine(task.subject, 80)} | ${task.status}${reason}`;
}

function formatCaptureLine(capture: CompactionCaptureHostFacts | null): string | null {
  if (!capture) return null;
  const exitText =
    capture.readiness.state === 'blocked' ? `${capture.readiness.exit} (${capture.readiness.code})` : 'none';
  const restore = capture.failureCodes?.length ? ` | restoreCodes=${capture.failureCodes.join(',')}` : '';
  return `Capture: context=${capture.contextId ?? 'none'} | replay=${capture.replaySessionId ?? 'none'} | input=${capture.inputId ?? 'none'} | signedEntry=${capture.signedEntryInputId ?? 'none'} | signedEntryMatch=${capture.matchesSignedEntry ? 'yes' : 'no'} | readiness=${capture.readiness.state} | exit=${exitText}${restore}`;
}

function formatFailureLine(failure: FailureAggregate): string {
  return `- ${failure.toolName} | ${failure.code} | exit=${failure.exit} | count=${failure.count} | refs=#${failure.firstIndex}..#${failure.lastIndex}`;
}

function renderHostFactsSections(input: {
  taskLines: string[];
  omittedTasks: number;
  captureLine: string | null;
  failureLines: string[];
  omittedFailures: number;
}): string {
  if (
    input.captureLine === null &&
    input.taskLines.length === 0 &&
    input.omittedTasks === 0 &&
    input.failureLines.length === 0 &&
    input.omittedFailures === 0
  ) {
    return '';
  }
  const lines = ['[Host facts; authoritative state]'];
  if (input.captureLine !== null) lines.push(input.captureLine);
  if (input.taskLines.length || input.omittedTasks > 0) {
    const suffix = input.omittedTasks > 0 ? ` (${input.omittedTasks} older omitted; query task_list)` : '';
    lines.push(`Tasks${suffix}:`, ...input.taskLines);
  }
  if (input.failureLines.length || input.omittedFailures > 0) {
    const suffix = input.omittedFailures > 0 ? ` (${input.omittedFailures} older omitted)` : '';
    lines.push(`Tool failures${suffix}:`, ...input.failureLines);
  }
  return lines.join('\n');
}

/**
 * Formats host-owned authoritative task, capture identity, and deduped journal failure facts
 * for direct injection into the resumption window, bypassing LLM summarization.
 */
export function buildCompactionHostFacts(input: BuildCompactionHostFactsInput): string {
  const countTokens = input.estimateTokens ?? ((text: string) => charsToTokens(text.length));
  const prioritizedTasks = [...input.tasks].sort((a, b) => {
    const aDone = a.status === 'completed' ? 1 : 0;
    const bDone = b.status === 'completed' ? 1 : 0;
    return bDone - aDone || a.updatedAt - b.updatedAt;
  });
  let taskLines = prioritizedTasks.map(formatTaskLine);
  let omittedTasks = 0;
  let failureLines = collectToolFailures(input.journalMessages).map(formatFailureLine);
  let omittedFailures = 0;
  const captureLine = formatCaptureLine(input.capture);

  let rendered = renderHostFactsSections({ taskLines, omittedTasks, captureLine, failureLines, omittedFailures });
  while (countTokens(rendered) > HOST_FACTS_MAX_TOKENS && taskLines.length > 0) {
    taskLines = taskLines.slice(1);
    omittedTasks += 1;
    rendered = renderHostFactsSections({ taskLines, omittedTasks, captureLine, failureLines, omittedFailures });
  }
  while (countTokens(rendered) > HOST_FACTS_MAX_TOKENS && failureLines.length > 0) {
    failureLines = failureLines.slice(1);
    omittedFailures += 1;
    rendered = renderHostFactsSections({ taskLines, omittedTasks, captureLine, failureLines, omittedFailures });
  }
  return rendered;
}
