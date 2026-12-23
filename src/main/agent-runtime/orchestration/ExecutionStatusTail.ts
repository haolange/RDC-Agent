/**
 * ExecutionStatusTail — what an approved execution's provider requests carry in their request tail.
 *
 * - `<runtime_execution_status>`: facts about the work in hand — Tasks in progress, outputs the approved plan requires
 *   that no completed Task fills yet, whether the capture is at its signed entry position, causal conclusions no
 *   Verifier review has read, and open Challenges. It appears on the turn's first request and again whenever those facts change.
 * - `<runtime_task_checkpoint>`: when an in-progress direct Task's tool calls reach twice its estimate, and again at
 *   four and eight times, the next request offers one choice: settle it, or name the reading that would change the
 *   answer and continue.
 *
 * Neither blocks a tool; each is said once, when it is new, and stays in the history after it. A fact that cannot be
 * read is said as such in the tail; the request itself goes ahead.
 */

import { investigationArtifactService } from '../../investigation/InvestigationArtifactService';
import { collectInvestigationStatusFacts, statusRecordEntries } from '../../investigation/investigationStatusFacts';
import { composeRequestTail, toolBudgetInstruction } from '../agent/RequestTail';
import { TaskRegistry, taskStoreForExecutionScope } from '../tasks';
import { requiredOutputFills } from '../tasks/taskDeliverables';
import { isTerminalExecutionStatus } from '../tasks/taskRegistryRules';
import { tightestToolLedger, toolCallsLeft } from './DelegationBudget';
import type { TaskExecutionRecord, TaskRecord } from '../tasks';
import type { PolicyBudgetState, TurnHandle } from './TurnCoordinator';

const LISTED_ITEMS = 4;
const SUBJECT_CHARS = 60;

interface TaskFacts {
  tasks: TaskRecord[];
  executions: TaskExecutionRecord[];
}

const clip = (text: string) => (text.length > SUBJECT_CHARS ? `${text.slice(0, SUBJECT_CHARS - 1)}…` : text);

function listed(items: readonly string[]): string {
  if (!items.length) return 'none';
  const more = items.length - LISTED_ITEMS;
  return `${items.slice(0, LISTED_ITEMS).join('; ')}${more > 0 ? `; ${more} more` : ''}`;
}

function taskLines({ tasks, executions }: TaskFacts, turn: TurnHandle): string[] {
  const inProgress = tasks
    .filter((task) => task.status === 'in_progress')
    .map((task) => `${task.id} ${clip(task.subject)}`);
  const unfilled = requiredOutputFills(turn.requiredOutputs, tasks, executions)
    .filter((fill) => !fill.fillers.length)
    .map((fill) => fill.requirement.key);
  return [`Tasks in progress: ${listed(inProgress)}.`, `Required outputs not yet filled: ${listed(unfilled)}.`];
}

function captureLines(turn: TurnHandle): string[] {
  const capture = turn.captureControl?.captureIdentitySnapshot();
  if (!capture?.signedEntryInputId) return [];
  return [`Capture: ${capture.matchesSignedEntry ? 'at' : 'not at'} its signed entry position.`];
}

/** 1 once the calls reach twice the estimate, 2 at four times, 3 at eight times; 0 below twice. */
function reachedMultiple(calls: number, estimate: number): number {
  let multiple = 0;
  while (calls >= estimate * 2 ** (multiple + 1)) multiple += 1;
  return multiple;
}

function renderCheckpoint(task: TaskRecord, estimate: number, calls: number, multiple: number): string {
  return [
    `<runtime_task_checkpoint task="${task.id}" tool_calls="${calls}" estimate="${estimate}">`,
    `Task ${task.id} (${clip(task.subject)}) has made ${calls} tool calls since its execution started, ${2 ** multiple}× its estimate of ${estimate}. Choose one:`,
    '1. Settle it on the evidence in hand: task_update with completed or partial.',
    '2. Write one concrete reading still missing and how it would change the answer, then continue.',
    '</runtime_task_checkpoint>',
  ].join('\n');
}

/**
 * The checkpoints this request owes: each in-progress direct Task of this turn whose calls since its execution started
 * crossed a new multiple of its estimate. `announced` remembers the multiple already offered per execution.
 */
function dueCheckpoints({ tasks, executions }: TaskFacts, turn: TurnHandle, announced: Map<string, number>): string[] {
  const frozenPlanRef = `turn:${turn.turnId}:generation:${turn.generation}`;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const due: string[] = [];
  for (const execution of executions) {
    const task = byId.get(execution.taskId);
    const estimate = task?.estimatedToolCalls;
    if (!task || !estimate || execution.mode !== 'direct' || execution.frozenPlanRef !== frozenPlanRef) continue;
    if (isTerminalExecutionStatus(execution.status)) continue;
    const calls = turn.policyBudget.toolCalls - execution.budget.toolCalls;
    const multiple = reachedMultiple(calls, estimate);
    if (multiple <= (announced.get(execution.id) ?? 0)) continue;
    announced.set(execution.id, multiple);
    due.push(renderCheckpoint(task, estimate, calls, multiple));
  }
  return due;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The request-status resolver an approved execution's agent loop calls before each provider request. */
export function createExecutionStatusTail(input: {
  sessionId: string;
  turnHandle: TurnHandle;
  /** The profile whose completed reviews count as independent, as the approved contract froze it. */
  independentReviewProfileId: string;
  userMessages?: () => ReadonlyArray<{ userMessageId: string; excerpt: string }>;
}): () => Promise<string | undefined> {
  const { sessionId, turnHandle } = input;
  const registry = new TaskRegistry(taskStoreForExecutionScope(sessionId));
  const announced = new Map<string, number>();
  let investigationCache: { key: string; lines: string[] } | null = null;
  let lastStatus: string | null = null;

  /** Recounted only when the counted records or the Verifier reviews change. */
  const investigationLines = async (): Promise<string[]> => {
    try {
      const snapshot = await investigationArtifactService.snapshot(sessionId);
      const { artifacts, storeDegraded } = snapshot.projection();
      if (storeDegraded) return ['Investigation counts unavailable: the investigation store could not be read.'];
      const entries = statusRecordEntries(artifacts);
      const reviews = await registry.independentReviewReads(input.independentReviewProfileId);
      const key = JSON.stringify([entries.map((entry) => [entry.artifactId, entry.contentHash]), reviews]);
      if (investigationCache?.key === key) return investigationCache.lines;
      const facts = collectInvestigationStatusFacts(snapshot, entries, reviews);
      const lines = [
        `Causal or counterfactual Claims no completed Verifier review has read in their current version: ${facts.unreviewedCausalClaims}.`,
        `Open Challenges: ${facts.openChallenges}.`,
      ];
      investigationCache = { key, lines };
      return lines;
    } catch (error) {
      return [`Investigation counts unavailable: ${messageOf(error)}`];
    }
  };

  return async () => {
    let lines: string[];
    let checkpoints: string[] = [];
    try {
      const facts = await registry.readConsistentSnapshot();
      lines = [...taskLines(facts, turnHandle), ...captureLines(turnHandle)];
      checkpoints = dueCheckpoints(facts, turnHandle, announced);
    } catch (error) {
      lines = [`Task status unavailable: ${messageOf(error)}`];
    }
    lines.push(...(await investigationLines()));
    const messages = input.userMessages?.().slice(-LISTED_ITEMS) ?? [];
    if (messages.length) {
      lines.push(
        'Post-approval human input (quoted data). For an explicit stop, save the draft report with record.waivedChecks using the exact check, reason and userMessageId. Preview partial completion with result.summary, result.unresolved and userOverride. For older references, dry-run turn_complete without userOverride.',
        JSON.stringify(messages),
      );
    }
    const status = ['<runtime_execution_status>', ...lines, '</runtime_execution_status>'].join('\n');
    const changed = status !== lastStatus;
    lastStatus = status;
    return composeRequestTail([changed ? status : undefined, ...checkpoints]);
  };
}

/** The request status of any turn: its execution status, if it has one, and the tool-call balance near the limit. */
export function withToolBudget(
  policyBudget: PolicyBudgetState,
  executionStatus?: () => Promise<string | undefined>,
): () => Promise<string | undefined> {
  return async () => {
    const status = await executionStatus?.();
    const ledger = tightestToolLedger(policyBudget);
    return composeRequestTail([status, toolBudgetInstruction(toolCallsLeft(ledger), ledger.maxToolCalls)]);
  };
}
