import { readableToolName } from '../agent/mcpToolNames';
import type { ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import type {
  UsageAgentRow,
  UsageCallView,
  UsageLedgerLine,
  UsageReport,
  UsageTurnView,
} from '@shared/types/usageReport';

const NON_OCCUPYING_BREAKDOWN_IDS = new Set<ContextUsageBreakdownId>(['deferred_tools']);

/**
 * A request's estimated context by category, scaled so the occupying categories sum to the tokens the provider
 * reported; deferred tool schemas stay as estimated, and the rest of the prompt budget, when there is one, is free.
 */
export function buildScaledBreakdown(
  raw: readonly ContextUsageBreakdownEntry[] | null,
  occupiedTokens: number,
  promptBudgetTokens: number | null,
): ContextUsageBreakdownEntry[] | null {
  if (!raw || raw.length === 0) return null;
  const occupying = raw.filter((entry) => !NON_OCCUPYING_BREAKDOWN_IDS.has(entry.id));
  const passthrough = raw.filter((entry) => NON_OCCUPYING_BREAKDOWN_IDS.has(entry.id));
  const estimateSum = occupying.reduce((total, entry) => total + entry.tokens, 0);
  const scaleFactor = estimateSum > 0 && occupiedTokens > 0 ? occupiedTokens / estimateSum : 1;
  const scaled = (entry: ContextUsageBreakdownEntry, factor: number): ContextUsageBreakdownEntry => ({
    id: entry.id,
    tokens: Math.max(0, Math.round(entry.tokens * factor)),
    ...(entry.count !== undefined ? { count: entry.count } : {}),
  });
  return [
    ...occupying.map((entry) => scaled(entry, scaleFactor)),
    ...passthrough.map((entry) => scaled(entry, 1)),
    ...(promptBudgetTokens ? [{ id: 'free' as const, tokens: Math.max(0, promptBudgetTokens - occupiedTokens) }] : []),
  ];
}

/** The run a ledger line counts toward: the conversation run, or the turn when the turn ran outside one. */
export function usageRunKey(line: Pick<UsageLedgerLine, 'runId' | 'turnId'>): string | null {
  return line.runId ?? line.turnId;
}

const sum = (values: Array<number | undefined>): number | undefined =>
  values.some((value) => value !== undefined)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : undefined;

function callView(line: UsageLedgerLine): UsageCallView {
  return {
    at: line.at,
    scope: line.scope,
    agentId: line.agentId,
    modelId: line.modelId,
    inputTokens: line.inputTokens,
    outputTokens: line.outputTokens,
    ...(line.cacheHitTokens !== undefined ? { cacheHitTokens: line.cacheHitTokens } : {}),
    ...(line.cacheMissTokens !== undefined ? { cacheMissTokens: line.cacheMissTokens } : {}),
    ...(line.cost ? { cost: line.cost.total } : {}),
    tools: line.tools.map(readableToolName),
    occupancy: line.promptBudgetTokens ? Math.min(1, line.inputTokens / line.promptBudgetTokens) : null,
    request: line.request ? { scopeId: line.scopeId, ...line.request } : null,
    ...(line.tokensBefore !== undefined ? { tokensBefore: line.tokensBefore } : {}),
    ...(line.tokensAfter !== undefined ? { tokensAfter: line.tokensAfter } : {}),
  };
}

function turnView(runKey: string, lines: UsageLedgerLine[]): UsageTurnView {
  const own = lines.filter((line) => line.scope === 'turn');
  const last = own.at(-1);
  const occupancies = own.flatMap((line) =>
    line.promptBudgetTokens ? [Math.min(1, line.inputTokens / line.promptBudgetTokens)] : [],
  );
  const cost = sum(lines.map((line) => line.cost?.total));
  return {
    runKey,
    startedAt: lines[0]!.at,
    inputTokens: lines.reduce((total, line) => total + line.inputTokens, 0),
    outputTokens: lines.reduce((total, line) => total + line.outputTokens, 0),
    ...(cost !== undefined ? { cost } : {}),
    peakOccupancy: occupancies.length ? Math.max(...occupancies) : null,
    breakdown: last?.breakdown ?? null,
    promptBudgetTokens: last?.promptBudgetTokens ?? null,
    calls: lines.map(callView),
  };
}

function agentRows(lines: UsageLedgerLine[]): UsageAgentRow[] {
  const rows = new Map<string, UsageAgentRow>();
  for (const line of lines) {
    const row = rows.get(line.agentId) ?? { agentId: line.agentId, calls: 0, inputTokens: 0, outputTokens: 0 };
    row.calls += 1;
    row.inputTokens += line.inputTokens;
    row.outputTokens += line.outputTokens;
    if (line.cost) row.cost = (row.cost ?? 0) + line.cost.total;
    rows.set(line.agentId, row);
  }
  return [...rows.values()].sort(
    (left, right) => right.inputTokens + right.outputTokens - (left.inputTokens + left.outputTokens),
  );
}

/** A session's usage report from its ledger: turns in the order they started, each with every call it caused. */
export function buildUsageReport(lines: readonly UsageLedgerLine[]): UsageReport {
  const byRun = new Map<string, UsageLedgerLine[]>();
  const background: UsageLedgerLine[] = [];
  for (const line of lines) {
    const key = usageRunKey(line);
    if (key === null) {
      background.push(line);
      continue;
    }
    const runLines = byRun.get(key);
    if (runLines) runLines.push(line);
    else byRun.set(key, [line]);
  }
  const turns = [...byRun.entries()]
    .map(([key, runLines]) => turnView(key, runLines))
    .sort((left, right) => left.startedAt - right.startedAt);
  const cost = sum(lines.map((line) => line.cost?.total));
  const cacheHitTokens = sum(lines.map((line) => line.cacheHitTokens));
  const cacheMissTokens = sum(lines.map((line) => line.cacheMissTokens));
  return {
    turns,
    background: background.map(callView),
    agents: agentRows([...lines]),
    totals: {
      calls: lines.length,
      compactions: lines.filter((line) => line.scope === 'compaction').length,
      inputTokens: lines.reduce((total, line) => total + line.inputTokens, 0),
      outputTokens: lines.reduce((total, line) => total + line.outputTokens, 0),
      ...(cost !== undefined ? { cost } : {}),
      ...(cacheHitTokens !== undefined || cacheMissTokens !== undefined
        ? { cacheHitTokens: cacheHitTokens ?? 0, cacheMissTokens: cacheMissTokens ?? 0 }
        : {}),
    },
  };
}
