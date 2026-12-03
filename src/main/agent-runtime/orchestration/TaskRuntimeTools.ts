import { AppError } from '@shared/errors/appError';
import {
  createTaskTools,
  TaskRegistry,
  createSessionTaskStore,
  taskStoreForExecutionScope,
  getDelegatedTaskScope,
} from '../tasks';
import { requestSnapshotStore } from '../prompt/RequestSnapshotStore';
import { bindTaskRootBudget } from './TaskRootBudget';
import { readLiveTaskBudget } from './TaskRuntimeBudgetView';
import type { TurnHandle } from './TurnCoordinator';
import type { ActiveTurnLookup } from './orchestratorTypes';
import type { AgentTool } from '../agent/AgentTool';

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
    startOptions: async (taskId) => {
      const turn = input.turnHandle ?? input.activeTurns.getActiveTurn(resolvedSessionId);
      const scopedExecutions = await registry.listExecutions(taskId);
      const priorRootBudgetId = delegatedScope?.executionId
        ? (await registry.getExecution(delegatedScope.executionId))?.rootBudgetId
        : scopedExecutions.at(-1)?.rootBudgetId;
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
    return {
      ...tool,
      execute: async (...args: Parameters<typeof execute>) => {
        await recovery;
        return execute(...args);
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
        if (!['progress', 'blocked', 'decision_required'].includes(kind) || !body || body.length > 8_000)
          throw new AppError('SUBAGENT_REPORT_INVALID');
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
