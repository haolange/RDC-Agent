import { isEphemeralScopeId, isSubagentScopeId, isTransientScopeId, rootScopeId } from '@shared/utils/executionScope';
import { cacheHitRatePercent } from '../providers/internal/normalizeCacheUsage';
import { workflowProjectionPublisher } from '../orchestration/WorkflowProjectionPublisher';
import { sessionContextStore, sessionRecordStore } from '../../sessions/store/sessionStores';
import { planEffectiveModelRequest } from '../../settings/provider-catalog/EffectiveModelResolver';
import { settingsService } from '../../settings/settings-core/SettingsService';
import { resolveCompactionPercentForSession } from './compactionPercent';
import { buildScaledBreakdown, buildUsageReport, usageRunKey } from './usageLedger';
import { usageTurnOf } from './usageLineage';
import type {
  ContextUsageBreakdownEntry,
  RunContextUsageReadResult,
  RunContextUsageRequest,
  RunContextUsageSummary,
} from '@shared/types/session';
import type { AgentRole } from '@shared/types/agent';
import type { UsageCost, UsageLedgerLine, UsageReport } from '@shared/types/usageReport';

export interface RunLlmExecutionSummary {
  providerId: string;
  modelId: string;
  sessionId: string;
  successfulCallCount: number;
  failedCallCount: number;
  firstRequestId?: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens?: number;
  totalCacheWriteTokens?: number;
  totalCacheHitTokens?: number;
  totalCacheMissTokens?: number;
  lastTurnCacheHitTokens?: number;
  lastTurnCacheMissTokens?: number;
  totalReasoningTokens?: number;
  /** 本 run 累计成本（美元）；无定价遥测时缺省。 */
  totalCost?: number;
  /** 最近一次 LLM call 的成本明细；无该轮定价遥测时缺省。 */
  lastTurnCost?: UsageCost;
  lastOccupiedTokens?: number;
  lastPromptBreakdown?: ContextUsageBreakdownEntry[] | null;
  lastSnapshotAt?: number | null;
  routesUsed: Array<{
    agentId: AgentRole;
    providerId: string;
    modelId: string;
    requestId?: string;
    status: 'ok' | 'error';
  }>;
}

function hasMaterialProviderUsageTelemetry(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  reasoningTokens?: number;
  cost?: UsageCost;
}): boolean {
  return [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.cacheHitTokens,
    usage.cacheMissTokens,
    usage.reasoningTokens,
    usage.cost?.total,
  ].some((value) => typeof value === 'number' && value > 0);
}

/** One completed provider call of an agent turn, as the turn's subscription observed it. */
export interface ProviderCallUsage {
  runId?: string;
  turnId: string;
  sessionId?: string | null;
  agentId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  reasoningTokens?: number;
  cost?: UsageCost;
  /** The request's context by category, composed from the request as it was sent. */
  precomputedBreakdown: ContextUsageBreakdownEntry[];
  /** The tools the response called, in order. */
  tools: string[];
  /** The stored request this call answered. */
  request: { turnKey: string; requestId: string };
}

/** The call that summarized an execution's history, with the occupancy it started from and ended at. */
export interface CompactionCallUsage {
  runId?: string;
  turnId: string;
  sessionId: string;
  agentId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  tokensBefore: number;
  tokensAfter: number;
}

interface RequestPlanFacts {
  promptBudgetTokens: number;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  compactionThresholdTokens: number | null;
}

type CallLine = Omit<UsageLedgerLine, 'at' | 'scope' | 'runId' | 'turnId' | 'scopeId' | 'promptBudgetTokens'>;

/** The ledger fields of a provider call, its context scaled to what the provider reported. */
function callLine(call: ProviderCallUsage, promptBudgetTokens: number | null): CallLine {
  return {
    agentId: call.agentId,
    providerId: call.providerId,
    modelId: call.modelId,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    ...(call.reasoningTokens !== undefined ? { reasoningTokens: call.reasoningTokens } : {}),
    ...(call.cacheReadTokens !== undefined ? { cacheReadTokens: call.cacheReadTokens } : {}),
    ...(call.cacheWriteTokens !== undefined ? { cacheWriteTokens: call.cacheWriteTokens } : {}),
    ...(call.cacheHitTokens !== undefined ? { cacheHitTokens: call.cacheHitTokens } : {}),
    ...(call.cacheMissTokens !== undefined ? { cacheMissTokens: call.cacheMissTokens } : {}),
    ...(call.cost ? { cost: call.cost } : {}),
    breakdown: buildScaledBreakdown(call.precomputedBreakdown, call.inputTokens, promptBudgetTokens),
    tools: call.tools,
    request: call.request,
  };
}

function emptySummary(
  line: Pick<UsageLedgerLine, 'providerId' | 'modelId'>,
  sessionId: string,
): RunLlmExecutionSummary {
  return {
    providerId: line.providerId,
    modelId: line.modelId,
    sessionId,
    successfulCallCount: 0,
    failedCallCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    routesUsed: [],
  };
}

/** Adds one call of the session's own conversation to its run's totals; the call's context becomes the latest. */
function accumulateCall(summary: RunLlmExecutionSummary, line: CallLine, at: number): void {
  summary.providerId = line.providerId;
  summary.modelId = line.modelId;
  summary.successfulCallCount += 1;
  summary.totalInputTokens += line.inputTokens;
  summary.totalOutputTokens += line.outputTokens;
  if (line.cacheReadTokens !== undefined)
    summary.totalCacheReadTokens = (summary.totalCacheReadTokens ?? 0) + line.cacheReadTokens;
  if (line.cacheWriteTokens !== undefined)
    summary.totalCacheWriteTokens = (summary.totalCacheWriteTokens ?? 0) + line.cacheWriteTokens;
  if (line.cacheHitTokens !== undefined || line.cacheMissTokens !== undefined) {
    const hit = line.cacheHitTokens ?? 0;
    const miss = line.cacheMissTokens ?? 0;
    summary.totalCacheHitTokens = (summary.totalCacheHitTokens ?? 0) + hit;
    summary.totalCacheMissTokens = (summary.totalCacheMissTokens ?? 0) + miss;
    summary.lastTurnCacheHitTokens = hit;
    summary.lastTurnCacheMissTokens = miss;
  } else {
    // The latest call had no cache telemetry: clear the last-call figures, keep the run totals.
    summary.lastTurnCacheHitTokens = undefined;
    summary.lastTurnCacheMissTokens = undefined;
  }
  if (line.reasoningTokens !== undefined)
    summary.totalReasoningTokens = (summary.totalReasoningTokens ?? 0) + line.reasoningTokens;
  if (line.cost) summary.totalCost = (summary.totalCost ?? 0) + line.cost.total;
  summary.lastTurnCost = line.cost;
  summary.lastOccupiedTokens = line.inputTokens;
  summary.lastPromptBreakdown = line.breakdown;
  summary.lastSnapshotAt = at;
}

/**
 * Aggregates usage emitted by the canonical Agent runtime and appends every provider call to its session's usage
 * ledger. Provider requests are intentionally not implemented here: every call must travel through AgentOrchestrator
 * and its PromptPlan -> RequestEnvelope -> RequestPlan pipeline.
 */
export class DebuggerLlmService {
  private readonly runSummaries = new Map<string, RunLlmExecutionSummary>();
  private readonly latestUsageKeysBySession = new Map<string, string>();

  resetRunSummary(runId: string): void {
    const summary = this.runSummaries.get(runId);
    this.runSummaries.delete(runId);
    if (summary?.sessionId && this.latestUsageKeysBySession.get(summary.sessionId) === runId) {
      this.latestUsageKeysBySession.delete(summary.sessionId);
    }
  }

  getRunSummary(runId: string): RunLlmExecutionSummary | null {
    const summary = this.runSummaries.get(runId);
    return summary ? { ...summary, routesUsed: summary.routesUsed.map((entry) => ({ ...entry })) } : null;
  }

  getSessionContextUsage(request: RunContextUsageRequest): RunContextUsageReadResult {
    if (isTransientScopeId(request.sessionId)) {
      return { usage: null, stale: false };
    }
    const key = request.runId ?? this.latestUsageKeysBySession.get(request.sessionId);
    const inMemory = key ? this.runSummaries.get(key) : undefined;
    if (key && inMemory?.sessionId === request.sessionId) {
      return { usage: this.toContextUsageSummary(key, inMemory), stale: false };
    }
    const persisted = this.foldLedgerRun(request.sessionId, request.runId);
    return { usage: persisted, stale: persisted !== null };
  }

  /** The session's usage report, folded from its ledger. */
  getUsageReport(sessionId: string): UsageReport {
    return buildUsageReport(sessionContextStore.readUsageLedger(sessionId));
  }

  recordAgentTurnUsage(call: ProviderCallUsage): void {
    if (!call.sessionId || !hasMaterialProviderUsageTelemetry(call)) return;
    if (isSubagentScopeId(call.sessionId)) {
      this.appendChildLine(call.sessionId, 'subagent', callLine(call, null));
      return;
    }
    const sessionId = call.sessionId;
    const key = call.runId ?? call.turnId;
    const plan = this.planRequest(call.providerId, call.modelId, sessionId);
    const line = callLine(call, plan.promptBudgetTokens || null);
    const at = Date.now();
    const summary = this.runSummaries.get(key) ?? emptySummary(line, sessionId);
    accumulateCall(summary, line, at);
    this.runSummaries.set(key, summary);
    this.latestUsageKeysBySession.set(sessionId, key);
    if (!isEphemeralScopeId(sessionId)) {
      sessionContextStore.appendUsageLedger(sessionId, {
        at,
        scope: 'turn',
        runId: call.runId ?? null,
        turnId: call.turnId,
        scopeId: sessionId,
        promptBudgetTokens: plan.promptBudgetTokens || null,
        ...line,
      });
    }
    this.broadcastRunUsage(summary, this.toContextUsageSummary(key, summary, plan));
  }

  /** A compaction call counts toward the report, not toward the run's In/Out or its latest context. */
  recordCompactionUsage(call: CompactionCallUsage): void {
    const line: CallLine = {
      agentId: call.agentId,
      providerId: call.providerId,
      modelId: call.modelId,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      breakdown: null,
      tools: [],
      request: null,
      tokensBefore: call.tokensBefore,
      tokensAfter: call.tokensAfter,
    };
    if (isSubagentScopeId(call.sessionId)) {
      this.appendChildLine(call.sessionId, 'compaction', line);
      return;
    }
    if (isEphemeralScopeId(call.sessionId)) return;
    sessionContextStore.appendUsageLedger(call.sessionId, {
      at: Date.now(),
      scope: 'compaction',
      runId: call.runId ?? null,
      turnId: call.turnId,
      scopeId: call.sessionId,
      promptBudgetTokens: null,
      ...line,
    });
  }

  /** A child execution's call lands in its root session's ledger, under the turn the child works for. */
  private appendChildLine(scopeId: string, scope: 'subagent' | 'compaction', line: CallLine): void {
    const sessionId = rootScopeId(scopeId);
    if (isEphemeralScopeId(sessionId)) return;
    const turn = usageTurnOf(scopeId);
    sessionContextStore.appendUsageLedger(sessionId, {
      at: Date.now(),
      scope,
      runId: turn?.runId ?? null,
      turnId: turn?.turnId ?? null,
      scopeId,
      promptBudgetTokens: null,
      ...line,
    });
  }

  /** A run's usage after a restart: its own calls in the ledger, folded the way they were counted live. */
  private foldLedgerRun(sessionId: string, runId: string | undefined): RunContextUsageSummary | null {
    const own = sessionContextStore.readUsageLedger(sessionId).filter((line) => line.scope === 'turn');
    const key = runId ?? (own.length ? usageRunKey(own.at(-1)!) : null);
    const runLines = own.filter((line) => usageRunKey(line) === key);
    if (!key || runLines.length === 0) return null;
    const summary = emptySummary(runLines[0]!, sessionId);
    for (const line of runLines) accumulateCall(summary, line, line.at);
    return this.toContextUsageSummary(key, summary);
  }

  private planRequest(providerId: string, modelId: string, sessionId: string): RequestPlanFacts {
    const turnControls = sessionRecordStore.readSession(sessionId)?.turnControls;
    const planning = planEffectiveModelRequest({
      providerId,
      modelId,
      providers: settingsService.providerConnections,
      controls: turnControls,
      compactionThresholdPercent: resolveCompactionPercentForSession(sessionId),
    });
    return planning.ok
      ? {
          promptBudgetTokens: planning.plan.contextBudgetTokens,
          contextWindowTokens: planning.plan.contextWindowTokens,
          maxOutputTokens: planning.plan.maxOutputTokens,
          compactionThresholdTokens: planning.plan.compactionThresholdTokens,
        }
      : { promptBudgetTokens: 0, contextWindowTokens: null, maxOutputTokens: null, compactionThresholdTokens: null };
  }

  private toContextUsageSummary(
    key: string,
    summary: RunLlmExecutionSummary,
    plan: RequestPlanFacts = this.planRequest(summary.providerId, summary.modelId, summary.sessionId),
  ): RunContextUsageSummary {
    const { promptBudgetTokens, contextWindowTokens, maxOutputTokens, compactionThresholdTokens } = plan;
    const occupiedTokens = summary.lastOccupiedTokens ?? 0;
    const hasCacheStats =
      typeof summary.totalCacheHitTokens === 'number' || typeof summary.totalCacheMissTokens === 'number';
    const cacheHitTokens = hasCacheStats ? (summary.totalCacheHitTokens ?? 0) : undefined;
    const cacheMissTokens = hasCacheStats ? (summary.totalCacheMissTokens ?? 0) : undefined;
    const lastHit = summary.lastTurnCacheHitTokens;
    const lastMiss = summary.lastTurnCacheMissTokens;
    const hasLastTurnCache = typeof lastHit === 'number' || typeof lastMiss === 'number';
    const lastTurnHit = hasLastTurnCache ? (lastHit ?? 0) : undefined;
    const lastTurnMiss = hasLastTurnCache ? (lastMiss ?? 0) : undefined;
    const lastTurnRate = hasLastTurnCache ? cacheHitRatePercent(lastTurnHit ?? 0, lastTurnMiss ?? 0) : undefined;
    const cumulativeRate = hasCacheStats ? cacheHitRatePercent(cacheHitTokens ?? 0, cacheMissTokens ?? 0) : undefined;
    return {
      runId: key,
      providerId: summary.providerId,
      modelId: summary.modelId,
      inputTokens: summary.totalInputTokens,
      outputTokens: summary.totalOutputTokens,
      totalTokens: summary.totalInputTokens + summary.totalOutputTokens,
      promptBudgetTokens,
      contextWindowTokens,
      maxOutputTokens,
      compactionThresholdTokens,
      usagePercent:
        promptBudgetTokens > 0
          ? Math.min(100, Math.max(0, Math.round((occupiedTokens / promptBudgetTokens) * 100)))
          : 0,
      occupiedTokens,
      breakdown: summary.lastPromptBreakdown ?? null,
      snapshotAt: summary.lastSnapshotAt ?? null,
      ...(summary.totalCacheReadTokens !== undefined ? { cacheReadTokens: summary.totalCacheReadTokens } : {}),
      ...(summary.totalCacheWriteTokens !== undefined ? { cacheWriteTokens: summary.totalCacheWriteTokens } : {}),
      ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
      ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
      ...(lastTurnHit !== undefined ? { lastTurnCacheHitTokens: lastTurnHit } : {}),
      ...(lastTurnMiss !== undefined ? { lastTurnCacheMissTokens: lastTurnMiss } : {}),
      ...(cacheHitTokens !== undefined ? { cacheSavedTokens: cacheHitTokens } : {}),
      ...(lastTurnRate !== undefined ? { lastTurnCacheHitRate: lastTurnRate } : {}),
      ...(cumulativeRate !== undefined ? { cumulativeCacheHitRate: cumulativeRate } : {}),
      ...(summary.totalReasoningTokens !== undefined ? { reasoningTokens: summary.totalReasoningTokens } : {}),
      ...(summary.lastTurnCost ? { cost: summary.lastTurnCost } : {}),
      ...(summary.totalCost !== undefined ? { cumulativeCost: summary.totalCost } : {}),
    };
  }

  private broadcastRunUsage(summary: RunLlmExecutionSummary, usage: RunContextUsageSummary): void {
    const session = sessionRecordStore.readSession(summary.sessionId);
    if (!session) return;
    workflowProjectionPublisher.publishRunUsage(
      {
        projectId: session.projectId,
        sessionId: session.sessionId,
      },
      usage,
    );
  }
}

export const debuggerLlmService = new DebuggerLlmService();
