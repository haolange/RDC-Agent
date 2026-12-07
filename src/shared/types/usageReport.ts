import type { ContextRequestRef } from './contextComposition';
import type { ContextUsageBreakdownEntry } from './session';

/** What a call cost in dollars, as the model's pricing splits it. */
export interface UsageCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total: number;
}

/**
 * What one provider call cost and carried. `turn` is a call of the session's own conversation, `subagent` a call of a
 * child execution it delegated to, `compaction` the call that summarized its history.
 */
export const USAGE_LEDGER_SCOPES = ['turn', 'subagent', 'compaction'] as const;
export type UsageLedgerScope = (typeof USAGE_LEDGER_SCOPES)[number];

/**
 * One line of a session's usage ledger, appended once per provider call and never rewritten. A child execution's calls
 * land in its root session's ledger under the turn that delegated to it; a background task outlives the turn that
 * started it, so its calls name no turn.
 */
export interface UsageLedgerLine {
  at: number;
  scope: UsageLedgerScope;
  runId: string | null;
  turnId: string | null;
  /** The execution scope that made the call: the session itself or one of its child scopes. */
  scopeId: string;
  agentId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  /** Present when the model has pricing. */
  cost?: UsageCost;
  /** The request's prompt budget for a turn call; a child or compaction call has none it is measured against. */
  promptBudgetTokens: number | null;
  /** The request's context by category as estimated before sending; a compaction call carries none. */
  breakdown: ContextUsageBreakdownEntry[] | null;
  /** The tools the response called, in order. */
  tools: string[];
  /** The stored request the call answered, under its scope's turn directory; a compaction call has none. */
  request: { turnKey: string; requestId: string } | null;
  /** The context occupancy a compaction started from and ended at. */
  tokensBefore?: number;
  tokensAfter?: number;
}

/** One call as the report lists it. */
export interface UsageCallView {
  at: number;
  scope: UsageLedgerScope;
  agentId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  cost?: number;
  tools: string[];
  /** The share of its prompt budget the request filled, 0–1; null without a budget. */
  occupancy: number | null;
  /** The stored request, whose composition the report can open; null for a compaction call. */
  request: ContextRequestRef | null;
  tokensBefore?: number;
  tokensAfter?: number;
}

/** One turn of the conversation: its own calls, the calls it delegated and any compaction it ran. */
export interface UsageTurnView {
  runKey: string;
  startedAt: number;
  inputTokens: number;
  outputTokens: number;
  cost?: number;
  /** The fullest any of its own requests got, 0–1; null when none had a budget. */
  peakOccupancy: number | null;
  /** Its last own request's context by category, scaled to the tokens the provider reported. */
  breakdown: ContextUsageBreakdownEntry[] | null;
  promptBudgetTokens: number | null;
  calls: UsageCallView[];
}

export interface UsageAgentRow {
  agentId: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost?: number;
}

/** A session's usage folded from its ledger, oldest turn first. */
export interface UsageReport {
  turns: UsageTurnView[];
  /** Calls of background tasks, which belong to no turn. */
  background: UsageCallView[];
  agents: UsageAgentRow[];
  totals: {
    calls: number;
    compactions: number;
    inputTokens: number;
    outputTokens: number;
    cost?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
  };
}

/** The usage report's own component: the turns, each opening onto its calls and context. */
export interface UsageTurnsView {
  type: 'usageTurns';
  turns: UsageTurnView[];
  background: UsageCallView[];
}

export interface UsageReportRequest {
  sessionId: string;
}
