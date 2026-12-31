import { isTaskLifecycleTool, loopTextItems, loopThinkingItems } from '@shared/conversation/loopItems';
import { formatDurationMs } from './workProcessFormat';
import { groupImageRows } from './groupImageRows';
import { groupReadRows } from './groupReadRows';
import { ownStepCalls, withNestedRows } from './workProcessNestedRows';
import type { ConversationToolCall, ConversationWorkBlock } from '@shared/types/conversation';
import type { AppLanguage } from '@shared/types/settings';
import type { LoopPresentationUnit, StandalonePresentationUnit } from './workProcessUnits';
import type { WorkProcessRow } from './workProcessTypes';
import type {
  BlockProjectionContext,
  LoopProjectionDeps,
  ThinkingItemPresentation,
} from './workProcessBlockProjection';

export function isVisibleToolCall(call: ConversationToolCall): boolean {
  // The child owns the actual search/read. An approved relay has no page or query of its own.
  if (
    call.delegatedRequest &&
    call.approval?.status === 'approved' &&
    call.status === 'complete' &&
    (call.toolName === 'web_fetch' || call.toolName === 'web_search')
  )
    return false;
  if (call.approval || call.planReview || call.userInputQuestions) return true;
  return (
    call.status === 'error' ||
    call.status === 'running' ||
    call.status === 'complete' ||
    call.executionStartedAt !== undefined
  );
}

/** A cached verdict is the same review. Keep its original position and gather the invocation in its diagnostics. */
function projectLoopToolCall(call: ConversationToolCall, ctx: BlockProjectionContext): WorkProcessRow | null {
  const row = ctx.createToolRow(call);
  if (row.type !== 'tool' || row.outcome?.type !== 'completion' || !row.outcome.review) return row;
  const { review, ...outcome } = row.outcome;
  const { reused, ...verdict } = review;
  const key = JSON.stringify([outcome, verdict]);
  const original = reused ? ctx.closingReviewRows.get(key) : undefined;
  if (original) {
    original.diagnostics = [...(original.diagnostics ?? []), ...(row.diagnostics ?? [])];
    original.outcome = row.outcome;
    return null;
  }
  // Tool rows can be cached across renders. Only this projection's copy accrues subsequent cached decisions.
  const visible = { ...row };
  ctx.closingReviewRows.set(key, visible);
  return visible;
}

export function projectLlmTurn(
  block: ConversationWorkBlock,
  deps: LoopProjectionDeps,
  ctx: BlockProjectionContext,
  snapshots: ConversationWorkBlock[] = [],
  interactions: ConversationWorkBlock[] = [],
  superseded = false,
): LoopPresentationUnit | StandalonePresentationUnit | null {
  const outputPhase = superseded ? 'commentary' : deps.resolveOutputPhase(block);
  const reasoningState = deps.resolveReasoningState(block);
  const stopReason = block.result?.stopReason;
  // Successful TaskRegistry mutations already have authoritative snapshots;
  // pending approval and failed mutations still need their own interaction/error.
  const orderedSteps = [
    ...ownStepCalls(block.toolCalls).map((call) => ({
      order: call.displayOrder,
      time: call.executionStartedAt ?? call.approval?.requestedAt ?? call.startedAt,
      row:
        !isVisibleToolCall(call) ||
        (isTaskLifecycleTool(call.toolName) &&
          call.status !== 'error' &&
          (!call.approval || call.approval.status === 'approved'))
          ? null
          : call.delegation
            ? ({
                type: 'subagent',
                id: call.id,
                status: call.status,
                profile: call.delegation.profile,
                task: call.delegation.task,
                mode: call.delegation.mode,
                argsPreview: call.argsPreview ?? '',
                resultPreview: call.resultPreview ?? '',
                executionId: call.delegation.executionId,
                generation: call.delegation.generation,
                duration: formatDurationMs(ctx.t.language, call.executionStartedAt, call.completedAt),
              } as WorkProcessRow)
            : withNestedRows(projectLoopToolCall(call, ctx), block.toolCalls, (nested) =>
                isVisibleToolCall(nested) ? ctx.createToolRow(nested) : null,
              ),
    })),
    ...snapshots
      .filter((snapshot) => snapshot.taskSnapshot)
      .map((snapshot) => ({
        order: snapshot.displayOrder,
        time: snapshot.startedAt,
        row: {
          type: 'taskSnapshot',
          id: snapshot.id,
          status: snapshot.status,
          change: snapshot.taskSnapshot!.change,
          completed: snapshot.taskSnapshot!.completed,
          total: snapshot.taskSnapshot!.total,
          items: snapshot.taskSnapshot!.items,
          duration: formatDurationMs(ctx.t.language, snapshot.startedAt, snapshot.completedAt),
        } as WorkProcessRow,
      })),
    ...interactions.flatMap((interaction) =>
      interaction.toolCalls.filter(isVisibleToolCall).map((call) => ({
        order: call.displayOrder,
        time: call.executionStartedAt ?? call.approval?.requestedAt ?? call.startedAt,
        row: ctx.createToolRow(call),
      })),
    ),
    ...loopOutputRows(block, superseded),
  ];
  // Each visible thinking block is its own row at the position it first streamed in.
  const thinkingRows = loopThinkingItems(block).flatMap((item) => {
    const presented = deps.resolveThinkingItem(block, item);
    if (!presented || isDuplicateThinking(presented, ctx, deps)) return [];
    return [
      {
        order: item.displayOrder,
        time: block.startedAt,
        row: {
          type: 'thinking',
          id: `${block.id}:thinking:${item.providerOutputRef.providerBlockKey}:${item.providerOutputRef.contentIndex}`,
          duration: '',
          status: presented.status === 'streaming' ? 'running' : 'complete',
          preview: presented.preview,
          label: presented.label,
          kind: presented.kind,
          visibility: presented.visibility,
          thinkingStatus: presented.status,
          openByDefault: presented.openByDefault,
        } as WorkProcessRow,
        presented,
      },
    ];
  });
  const loopRows: WorkProcessRow[] = [];
  const isFinalAnswer = outputPhase === 'final_answer' && !deps.isNonFinalStopReason(stopReason);
  // An answer-only loop with nothing else to show leaves the answer body as its only surface.
  if (isFinalAnswer && orderedSteps.length === 0 && thinkingRows.length === 0) return null;
  if ((reasoningState === 'opaque' || reasoningState === 'hidden') && orderedSteps.length === 0) return null;

  const hasDisplayableThinking = thinkingRows.length > 0;
  const hasSummaryThinking = thinkingRows.some((entry) => entry.presented.kind === 'summary');
  // Order is the shared display sequence only; every entry carries one.
  const ordered = [...orderedSteps, ...thinkingRows.map(({ order, time, row }) => ({ order, time, row }))].sort(
    (left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER),
  );
  const steps = ctx.groupProcessRows(ordered.flatMap(({ row }) => (row ? [row] : [])));
  if (steps.length === 0) {
    return null;
  }

  loopRows.push({
    type: 'section',
    id: block.id,
    loopId: block.id,
    status: block.status,
    hasActiveTools: block.toolCalls.some(
      (call) =>
        isTaskLifecycleTool(call.toolName) &&
        call.status === 'running' &&
        call.executionStartedAt !== undefined &&
        (!call.approval || call.approval.status === 'approved'),
    ),
    stepCount: deps.countToolSteps(steps),
    duration: formatDurationMs(ctx.t.language, block.startedAt, block.completedAt),
    steps,
    visibleSteps: groupSectionSteps(
      ordered.map(({ row }) => row),
      ctx.t.language,
    ),
    outputPhase,
    stopReason,
  });

  return {
    kind: 'loop',
    loopId: block.id,
    rows: loopRows,
    hasDisplayableThinking,
    hasSummaryThinking,
  };
}

/** Summaries repeated verbatim across loops show once; raw thinking is never collapsed this way. */
function isDuplicateThinking(
  presented: ThinkingItemPresentation,
  ctx: BlockProjectionContext,
  deps: LoopProjectionDeps,
): boolean {
  if (presented.kind === 'raw') return false;
  const key = deps.normalizeThinkingDedupKey(presented.preview);
  if (ctx.visibleThinkingKeys.has(key)) return true;
  ctx.visibleThinkingKeys.add(key);
  return false;
}

/** A suppressed call interrupts a contiguous run of image or web requests. */
function groupSectionSteps(steps: (WorkProcessRow | null)[], language: AppLanguage): WorkProcessRow[] {
  const output: WorkProcessRow[] = [];
  let run: WorkProcessRow[] = [];
  for (const row of steps) {
    if (row) run.push(row);
    else {
      output.push(...groupImageRows(groupReadRows(run, language)));
      run = [];
    }
  }
  return output.concat(groupImageRows(groupReadRows(run, language)));
}

/**
 * A loop's text rows. A loop whose answer the turn did not end on (the runtime sent it back and another loop followed)
 * shows that answer once, folded into one card at the position it started streaming; its commentary stays as written.
 */
function loopOutputRows(block: ConversationWorkBlock, superseded: boolean) {
  const items = loopTextItems(block);
  const answer = superseded ? items.filter((item) => item.phase !== 'commentary') : [];
  const rows = items
    .filter((item) => !answer.includes(item))
    .map((item) => ({
      order: item.displayOrder,
      time: block.startedAt,
      row: {
        type: 'output',
        id: `${block.id}:output:${item.providerOutputRef.contentIndex}`,
        status: item.status === 'streaming' ? 'running' : 'complete',
        text: item.text,
        phase: item.phase,
        duration: '',
      } as WorkProcessRow,
    }));
  const first = answer[0];
  if (!first) return rows;
  return [
    ...rows,
    {
      order: first.displayOrder,
      time: block.startedAt,
      row: {
        type: 'output',
        id: `${block.id}:superseded-answer`,
        status: 'complete',
        text: answer
          .map((item) => item.text)
          .join('')
          .trim(),
        phase: 'commentary',
        superseded: true,
        duration: '',
      } as WorkProcessRow,
    },
  ];
}
