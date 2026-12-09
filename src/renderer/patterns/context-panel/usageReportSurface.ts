import { formatValue } from '../../lib/valueFormat';
import type { Translator } from '../../i18n/messages';
import type { AppLanguage } from '@shared/types/settings';
import type { SurfaceNodeView, SurfaceView } from '@shared/types/surface';
import type { UsageCallView, UsageReport, UsageTurnsView } from '@shared/types/usageReport';

export type UsageReportView = SurfaceView<UsageTurnsView>;

/** The most turns the analysis prompt carries; older turns rarely change what is worth doing next. */
const PROMPT_TURNS = 30;

/** Each tool a call list used, under the name `label` gives it, with how often: `Shell ×3, Read artifact`. */
export function toolTally(calls: readonly Pick<UsageCallView, 'tools'>[], label: (toolName: string) => string): string {
  const counts = new Map<string, number>();
  for (const name of calls.flatMap((call) => call.tools)) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${label(name)} ×${count}` : label(name)))
    .join(', ');
}

/** The model reads tool ids as they are, the names its own tool list gives them. */
const wireName = (toolName: string) => toolName;

const tokensOf = (calls: readonly UsageCallView[]) =>
  calls.reduce((total, call) => total + call.inputTokens + call.outputTokens, 0);

/** One line of the analysis prompt for a group of calls, in figures a model reads without the report's layout. */
function promptLine(label: string, calls: readonly UsageCallView[], peak: number | null): string {
  const own = calls.filter((call) => call.scope !== 'subagent');
  const delegated = calls.filter((call) => call.scope === 'subagent');
  const compactions = calls.filter((call) => call.scope === 'compaction');
  const cost = calls.reduce((total, call) => total + (call.cost ?? 0), 0);
  return [
    `${label}: ${calls.length} calls`,
    `input ${calls.reduce((total, call) => total + call.inputTokens, 0)}`,
    `output ${calls.reduce((total, call) => total + call.outputTokens, 0)}`,
    ...(peak !== null ? [`peak context ${Math.round(peak * 100)}%`] : []),
    ...(cost > 0 ? [`cost $${cost.toFixed(4)}`] : []),
    ...(toolTally(own, wireName) ? [`tools ${toolTally(own, wireName)}`] : []),
    ...(delegated.length ? [`delegated ${delegated.length} calls, ${tokensOf(delegated)} tokens`] : []),
    ...(compactions.length ? [`compacted ${compactions.length}×`] : []),
  ].join(', ');
}

/** What the "ask" action sends: the person's request, then the report's figures turn by turn. */
export function usageAnalysisPrompt(report: UsageReport, t: Translator): string {
  const first = Math.max(0, report.turns.length - PROMPT_TURNS);
  const lines = [
    ...report.turns
      .slice(first)
      .map((turn, index) => promptLine(`turn ${first + index + 1}`, turn.calls, turn.peakOccupancy)),
    ...(report.background.length ? [promptLine('background tasks', report.background, null)] : []),
    `by agent: ${report.agents
      .map((row) => `${row.agentId} ${row.calls} calls ${row.inputTokens}/${row.outputTokens}`)
      .join('; ')}`,
  ];
  return t('usageReport.askPrompt', { data: lines.join('\n') });
}

function kpiNodes(report: UsageReport, t: Translator, language: AppLanguage): Record<string, SurfaceNodeView> {
  const { totals } = report;
  const cached = (totals.cacheHitTokens ?? 0) + (totals.cacheMissTokens ?? 0);
  return {
    tokens: {
      type: 'stat',
      label: t('usageReport.stat.tokens'),
      value: { value: totals.inputTokens + totals.outputTokens, format: 'tokens' },
      caption: t('usageReport.stat.tokensCaption', {
        input: formatValue(language, totals.inputTokens, 'tokens'),
        output: formatValue(language, totals.outputTokens, 'tokens'),
      }),
    },
    ...(totals.cost !== undefined
      ? { cost: { type: 'stat', label: t('usageReport.stat.cost'), value: { value: totals.cost, format: 'usd' } } }
      : {}),
    ...(cached > 0
      ? {
          cache: {
            type: 'stat',
            label: t('usageReport.stat.cacheHit'),
            value: { value: (totals.cacheHitTokens ?? 0) / cached, format: 'percent' },
          },
        }
      : {}),
    turns: {
      type: 'stat',
      label: t('usageReport.stat.turns'),
      value: { value: report.turns.length, format: 'count' },
      caption: t('usageReport.stat.turnsCaption', { calls: totals.calls }),
    },
  };
}

/**
 * The usage report as a surface the host composes: headline figures, the turns with their calls and context, the
 * agents that spent them, and a way to ask the agent what to change. The same renderer draws it as draws an answer's
 * interface or a Canvas report.
 */
export function usageReportSurface(
  report: UsageReport,
  t: Translator,
  language: AppLanguage,
  agentName: (id: string) => string | undefined,
): UsageReportView {
  const kpis = kpiNodes(report, t, language);
  const kpiIds = Object.keys(kpis);
  const withCost = report.agents.some((row) => row.cost !== undefined);
  return {
    kind: 'usage',
    root: 'root',
    nodes: {
      root: { type: 'stack', children: ['kpis', 'turnList', 'agents', 'actions'] },
      kpis: { type: 'grid', columns: kpiIds.length as 2 | 3 | 4, children: kpiIds },
      ...kpis,
      turnList: { type: 'usageTurns', turns: report.turns, background: report.background },
      agents: {
        type: 'table',
        title: t('usageReport.agents'),
        table: {
          columns: [
            { key: 'agent', label: t('usageReport.column.agent') },
            { key: 'calls', label: t('usageReport.column.calls'), format: 'count' },
            { key: 'input', label: t('usageReport.column.input'), format: 'tokens' },
            { key: 'output', label: t('usageReport.column.output'), format: 'tokens' },
            ...(withCost ? [{ key: 'cost', label: t('usageReport.column.cost'), format: 'usd' as const }] : []),
          ],
          rows: report.agents.map((row) => [
            agentName(row.agentId) ?? '—',
            row.calls,
            row.inputTokens,
            row.outputTokens,
            ...(withCost ? [row.cost ?? null] : []),
          ]),
        },
      },
      actions: {
        type: 'actions',
        items: [{ label: t('usageReport.ask'), action: { type: 'ask', prompt: usageAnalysisPrompt(report, t) } }],
      },
    },
  };
}
