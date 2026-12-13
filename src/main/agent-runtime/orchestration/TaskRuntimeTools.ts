import { AppError } from '@shared/errors/appError';
import {
  createTaskTools,
  TaskRegistry,
  createSessionTaskStore,
  taskStoreForExecutionScope,
  getDelegatedTaskScope,
} from '../tasks';
import { requestSnapshotStore } from '../prompt/RequestSnapshotStore';
import { runtimeLogService } from '../../runtime/RuntimeLogService';
import { listUnfinishedDirectTasks } from './DirectTaskTurnLifecycle';
import { bindTaskRootBudget } from './TaskRootBudget';
import { readLiveTaskBudget } from './TaskRuntimeBudgetView';
import { collectCompletionGaps, renderCompletionPreview } from './TurnCompletionChecklist';
import type { TurnHandle } from './TurnCoordinator';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { AgentTool, AgentToolResult } from '../agent/AgentTool';

const SETTLING_STATUSES: ReadonlySet<unknown> = new Set(['completed', 'partial', 'blocked']);
/** A Task tool call slower than this is logged, apart from the closing checklist that may follow it. */
const SLOW_TASK_TOOL_MS = 1_000;

/**
 * When an update settles the last direct Task of an approved-execution turn, the closing checklist rides on that
 * result, so the investigator learns what is left without a refused declaration. Read only: it records nothing and
 * counts nothing. The settlement itself has already committed, so a checklist that cannot be read is said as such.
 */
async function closingChecklistAfterSettlement(sessionId: string, turn: TurnHandle): Promise<string | null> {
  if (!turn.requiresApprovedGoalClosure) return null;
  const unfinished = await listUnfinishedDirectTasks({ sessionId, turnId: turn.turnId, generation: turn.generation });
  if (unfinished.length) return null;
  try {
    const gaps = await collectCompletionGaps({
      sessionId,
      turnHandle: turn,
      declaration: { disposition: 'completed', evidenceRefs: [] },
      preview: true,
    });
    return renderCompletionPreview(gaps);
  } catch (error) {
    return `Closing checklist unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function withText(result: AgentToolResult, text: string | null): AgentToolResult {
  return text ? { ...result, content: [...result.content, { type: 'text', text }] } : result;
}

export function createTaskRuntimeTools(input: {
  sessionId?: string | null;
  turnHandle?: TurnHandle | null;
  activeTurns: ActiveTurnLookup;
}): AgentTool[] {
  const resolvedSessionId = input.sessionId ?? input.turnHandle?.eventSink?.sessionId ?? null;
  const delegatedScope = resolvedSessionId ? getDelegatedTaskScope(resolvedSessionId) : null;
  const store = taskStoreForExecutionScope(resolvedSessionId, delegatedScope?.ownerSessionId, createSessionTaskStore);
  const ownerSessionId = delegatedScope?.ownerSessionId ?? resolvedSessionId;
  // A delegated child writes into its owner's store; its own turn still records the snapshot (TaskChangeRouting).
  const registry = new TaskRegistry(store, resolvedSessionId ? { changeOrigin: resolvedSessionId } : {});
  const recovery = registry.reconcileInterruptedExecutions();
  const tools = createTaskTools(registry, {
    scopeRootTaskId: delegatedScope?.rootTaskId,
    readLiveBudget: (rootBudgetId) =>
      readLiveTaskBudget(input.turnHandle ?? input.activeTurns.getActiveTurn(resolvedSessionId), rootBudgetId),
    readRequestUsage: resolvedSessionId ? () => requestSnapshotStore.readUsage(resolvedSessionId) : undefined,
    requestCurrentTurnStop: () => false,
    getCreationTurnRef: () => {
      const turn = input.turnHandle ?? input.activeTurns.getActiveTurn(resolvedSessionId);
      return turn?.turnId ? `turn:${turn.turnId}:generation:${turn.generation}` : undefined;
    },
    startOptions: async () => {
      const turn = input.turnHandle ?? input.activeTurns.getActiveTurn(resolvedSessionId);
      // Work in a delegated scope belongs to the delegating execution's root; any other run, a continuation of an older
      // Task included, is charged to this turn's root.
      const priorRootBudgetId = delegatedScope?.executionId
        ? (await registry.getExecution(delegatedScope.executionId))?.rootBudgetId
        : undefined;
      const rootBudgetId =
        turn?.policyBudget && ownerSessionId
          ? await bindTaskRootBudget(registry, ownerSessionId, turn.policyBudget, priorRootBudgetId)
          : undefined;
      return {
        parentExecutionId: delegatedScope?.executionId,
        preparation: turn?.taskPreparation ?? undefined,
        rootBudgetId,
        frozenPlanRef: turn?.turnId ? `turn:${turn.turnId}:generation:${turn.generation}` : undefined,
        budget: turn?.policyBudget
          ? {
              maxToolCalls: turn.policyBudget.maxToolCalls,
              toolCalls: turn.policyBudget.toolCalls,
              maxSubagents: turn.policyBudget.maxSubagents,
              subagents: turn.policyBudget.subagents,
              maxChildDepth: turn.policyBudget.maxChildDepth,
              childDepth: turn.subagentBudget.depth,
              deadlineAt: turn.policyBudget.wallStartedAt + turn.policyBudget.maxWallTimeMs,
            }
          : undefined,
      };
    },
  }).map((tool) => {
    const execute = tool.execute.bind(tool);
    const announcesClosing = tool.name === 'task_update' && !delegatedScope;
    return {
      ...tool,
      execute: async (...args: Parameters<typeof execute>) => {
        await recovery;
        const started = performance.now();
        const result = await execute(...args);
        const updateMs = Math.round(performance.now() - started);
        if (updateMs >= SLOW_TASK_TOOL_MS)
          runtimeLogService.log({
            scope: 'session',
            namespace: 'agent',
            title: 'Task tool timing',
            summary: `${tool.name} took ${updateMs} ms before any closing checklist.`,
            sessionId: resolvedSessionId,
          });
        const turn = input.turnHandle ?? input.activeTurns.getActiveTurn(resolvedSessionId);
        if (!announcesClosing || !resolvedSessionId || !turn || !SETTLING_STATUSES.has(args[1].status)) return result;
        return withText(result, await closingChecklistAfterSettlement(resolvedSessionId, turn));
      },
    };
  });
  if (delegatedScope?.executionId && delegatedScope.generation) {
    tools.push({
      name: 'subagent_report',
      label: 'Report Subagent Progress',
      description: 'Report meaningful progress, a blocker, or a decision request to the owning Task execution.',
      parameters: {
        type: 'object',
        required: ['kind', 'body'],
        properties: {
          kind: { type: 'string', enum: ['progress', 'blocked', 'decision_required'] },
          body: { type: 'string', maxLength: 8000 },
        },
      },
      permissionHint: 'readonly',
      spec: {
        isReadOnly: false,
        concurrency: 'orchestration-parallel',
        isDestructive: false,
        sideEffect: 'session',
        category: 'task',
        requiresApproval: false,
      },
      execute: async (_id, args) => {
        const kind = String(args.kind ?? '');
        const body = String(args.body ?? '').trim();
        if (!['progress', 'blocked', 'decision_required'].includes(kind))
          throw new AppError(
            'SUBAGENT_REPORT_INVALID',
            `kind ${JSON.stringify(kind)} is not valid; use progress, blocked or decision_required.`,
          );
        if (!body)
          throw new AppError(
            'SUBAGENT_REPORT_INVALID',
            'body is required: state the progress, the blocker or the decision needed.',
          );
        if (body.length > 8_000)
          throw new AppError(
            'SUBAGENT_REPORT_INVALID',
            `body is ${body.length} characters; at most 8000. Save the detail as an artifact and report its URI.`,
          );
        const message = await registry.appendExecutionMessage(delegatedScope.executionId!, {
          expectedGeneration: delegatedScope.generation!,
          kind: kind as 'progress' | 'blocked' | 'decision_required',
          direction: 'to_parent',
          body,
        });
        return {
          content: [{ type: 'text', text: `Report queued: ${message.id}` }],
          details: { messageId: message.id, sequence: message.sequence },
        };
      },
    });
  }
  return tools;
}
