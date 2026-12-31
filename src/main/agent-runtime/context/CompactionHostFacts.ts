import { z } from 'zod';
import { charsToTokens } from '@shared/utils/tokens';
import { CLOSING_REVIEW_ACTION_KINDS, CLOSING_REVIEW_VERDICTS } from '@shared/types/closingReview';
import { recordedFailureCode } from '../../runtime/toolFailure';
import { toolResultsOf } from '../../runtime/nestedToolExchanges';
import type { CaptureReadiness } from '@shared/types/captureReplay';
import type { AgentMessage, ToolResultMessage } from '../core/types';
import type { TaskRecord } from '../tasks/TaskContracts';
import type { OpenInvestigationWork } from '../../investigation/openInvestigationWork';

/** Maximum token budget reserved for host-injected compaction facts. */
export const HOST_FACTS_MAX_TOKENS = 3000;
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
  /** The checks the investigation recorded as still owed; a summary must not be what keeps them. */
  openWork?: OpenInvestigationWork | null;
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

/** The part of a `turn_complete` result's details that records its closing review. */
const TurnCompleteReviewDetailsSchema = z.object({
  disposition: z.string(),
  closingReview: z.object({
    verdict: z.enum(CLOSING_REVIEW_VERDICTS),
    basis: z.string().optional(),
    action: z.object({ kind: z.enum(CLOSING_REVIEW_ACTION_KINDS), instruction: z.string() }).optional(),
    errorCode: z.string().optional(),
  }),
});

function truncateSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 3))}...`;
}

function extractToolFailure(message: ToolResultMessage): { code: string; exit: string } | null {
  const parsed = ToolResultDetailsRecoverySchema.safeParse(message.details);
  if (parsed.success && parsed.data.runtimeRecovery.status === 'blocked') {
    return { code: parsed.data.runtimeRecovery.code, exit: parsed.data.runtimeRecovery.exit };
  }
  const code = recordedFailureCode(message);
  return code === null ? null : { code, exit: '-' };
}

function isToolResultMessage(message: AgentMessage): message is ToolResultMessage {
  return (
    message.role === 'toolResult' && 'toolName' in message && 'isError' in message && Array.isArray(message.content)
  );
}

/** A nested result keeps the journal position of the message that records it. */
function addToolFailure(map: Map<string, FailureAggregate>, message: ToolResultMessage, index: number): void {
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
}

function collectToolFailures(journalMessages: readonly AgentMessage[]): FailureAggregate[] {
  const map = new Map<string, FailureAggregate>();
  journalMessages.forEach((message, index) => {
    if (!isToolResultMessage(message)) return;
    for (const result of toolResultsOf(message)) addToolFailure(map, result, index);
  });
  return [...map.values()].sort((a, b) => a.lastIndex - b.lastIndex).slice(-FAILURE_ENTRIES_LIMIT);
}

/**
 * The last closing review recorded before the checkpoint, when it left the turn owing work: a rejection's basis and
 * required action, or a review that could not finish. An accepted declaration owes nothing and leaves no line.
 */
function formatClosingReviewLine(journalMessages: readonly AgentMessage[]): string | null {
  for (let index = journalMessages.length - 1; index >= 0; index -= 1) {
    const message = journalMessages[index]!;
    if (!isToolResultMessage(message) || message.toolName !== 'turn_complete') continue;
    const parsed = TurnCompleteReviewDetailsSchema.safeParse(message.details);
    if (!parsed.success) continue;
    const { disposition, closingReview } = parsed.data;
    if (closingReview.verdict === 'accept') return null;
    if (closingReview.verdict === 'unavailable')
      return `Closing review: could not finish for ${disposition} (${closingReview.errorCode ?? 'UNCODED'}); the declaration is not in effect | ref=#${index}`;
    const basis = truncateSingleLine(closingReview.basis ?? '', 240);
    const action = closingReview.action
      ? ` | required: ${closingReview.action.kind} — ${truncateSingleLine(closingReview.action.instruction, 240)}`
      : '';
    return `Closing review: not accepted for ${disposition}; the declaration is not in effect | basis: ${basis}${action} | ref=#${index}`;
  }
  return null;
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

function formatOpenWorkLines(openWork: OpenInvestigationWork | null | undefined): string[] {
  if (!openWork) return [];
  const lines = ['Open investigation work (records, read with investigation_read):'];
  if (openWork.frontier)
    lines.push(
      `- Next check (checkpoint ${openWork.frontier.checkpointId}): ${truncateSingleLine(openWork.frontier.text, 2000)}`,
    );
  for (const challenge of openWork.challenges)
    lines.push(
      `- Challenge ${challenge.challengeId} | on ${challenge.target} | ${truncateSingleLine(challenge.followUp, 300)}`,
    );
  if (openWork.omittedChallenges > 0)
    lines.push(`- ${openWork.omittedChallenges} more open Challenges; investigation_list kind=challenge lists them`);
  return lines;
}

function formatFailureLine(failure: FailureAggregate): string {
  return `- ${failure.toolName} | ${failure.code} | exit=${failure.exit} | count=${failure.count} | refs=#${failure.firstIndex}..#${failure.lastIndex}`;
}

function renderHostFactsSections(input: {
  taskLines: string[];
  omittedTasks: number;
  captureLine: string | null;
  closingReviewLine: string | null;
  openWorkLines: string[];
  failureLines: string[];
  omittedFailures: number;
}): string {
  if (
    input.captureLine === null &&
    input.closingReviewLine === null &&
    input.openWorkLines.length === 0 &&
    input.taskLines.length === 0 &&
    input.omittedTasks === 0 &&
    input.failureLines.length === 0 &&
    input.omittedFailures === 0
  ) {
    return '';
  }
  const lines = ['[Host facts; authoritative state]'];
  if (input.captureLine !== null) lines.push(input.captureLine);
  if (input.closingReviewLine !== null) lines.push(input.closingReviewLine);
  lines.push(...input.openWorkLines);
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
 * Formats host-owned authoritative task, capture identity, the last owed closing review, the investigation's open work
 * and deduped journal failure facts for direct injection into the resumption window, bypassing LLM summarization.
 * Capture, closing review and open work are never trimmed; over budget, older tasks go first, then older failures.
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
  const closingReviewLine = formatClosingReviewLine(input.journalMessages);
  const openWorkLines = formatOpenWorkLines(input.openWork);

  const render = (): string =>
    renderHostFactsSections({
      taskLines,
      omittedTasks,
      captureLine,
      closingReviewLine,
      openWorkLines,
      failureLines,
      omittedFailures,
    });
  let rendered = render();
  while (countTokens(rendered) > HOST_FACTS_MAX_TOKENS && taskLines.length > 0) {
    taskLines = taskLines.slice(1);
    omittedTasks += 1;
    rendered = render();
  }
  while (countTokens(rendered) > HOST_FACTS_MAX_TOKENS && failureLines.length > 0) {
    failureLines = failureLines.slice(1);
    omittedFailures += 1;
    rendered = render();
  }
  return rendered;
}
