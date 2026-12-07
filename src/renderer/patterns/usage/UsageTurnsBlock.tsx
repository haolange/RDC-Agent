import { useId, useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatClockTime } from '../../lib/formatTime';
import { formatValue } from '../../lib/valueFormat';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { ContextBreakdownLegend } from '../ContextBreakdownLegend';
import { SEGMENT_LABEL_KEYS } from '../contextBreakdownMeta';
import { breakdownSegments, ContextSegmentBar } from '../ContextSegmentBar';
import { toolTally } from './usageReportSurface';
import type { Translator } from '../../i18n/messages';
import type { AppLanguage } from '@shared/types/settings';
import type { ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import type { UsageCallView, UsageTurnView, UsageTurnsView } from '@shared/types/usageReport';
import './usage-report.css';

/** What a row of the list sums: a turn, or the background tasks that belong to none. */
interface UsageGroup {
  key: string;
  label: string;
  startedAt: number;
  calls: UsageCallView[];
  inputTokens: number;
  outputTokens: number;
  cost?: number;
  peakOccupancy: number | null;
  breakdown: ContextUsageBreakdownEntry[] | null;
  promptBudgetTokens: number | null;
}

const percent = (language: AppLanguage, fraction: number) => formatValue(language, fraction, 'percent');

/** A request's context by category, over its prompt budget, or over what it held when the budget is unknown. */
function contextBar(group: UsageGroup, t: Translator) {
  if (!group.breakdown) return null;
  const segments = breakdownSegments(
    group.breakdown,
    (entry) => `${t(SEGMENT_LABEL_KEYS[entry.id])} · ${formatTokenCount(entry.tokens)}`,
  );
  const held = segments.reduce((total, segment) => total + segment.tokens, 0);
  return { entries: group.breakdown, segments, total: group.promptBudgetTokens ?? held };
}

/** The row's calls, oldest first: who made each, what it cost, the tools it asked for and what a compaction freed. */
function CallTable({ calls }: { calls: readonly UsageCallView[] }) {
  const { t, language } = useI18n();
  const withCache = calls.some((call) => call.cacheHitTokens !== undefined || call.cacheMissTokens !== undefined);
  const withCost = calls.some((call) => call.cost !== undefined);
  const tokens = (value: number | undefined) => (value === undefined ? '—' : formatValue(language, value, 'tokens'));
  const cacheRate = (call: UsageCallView) => {
    const seen = (call.cacheHitTokens ?? 0) + (call.cacheMissTokens ?? 0);
    return seen > 0 ? percent(language, (call.cacheHitTokens ?? 0) / seen) : '—';
  };
  return (
    <div className="presentation-table-scroll">
      <table className="presentation-table usage-call-table">
        <thead>
          <tr>
            <th scope="col">{t('usageReport.column.kind')}</th>
            <th scope="col">{t('usageReport.column.agent')}</th>
            <th scope="col">{t('usageReport.column.input')}</th>
            <th scope="col">{t('usageReport.column.output')}</th>
            {withCache ? <th scope="col">{t('usageReport.column.cacheHit')}</th> : null}
            {withCost ? <th scope="col">{t('usageReport.column.cost')}</th> : null}
            <th scope="col">{t('usageReport.column.tools')}</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call, index) => (
            <tr key={`${call.at}:${index}`} className={cn(call.scope !== 'turn' && 'is-indirect')}>
              <td>
                <span className="usage-call-kind">{t(`usageReport.scope.${call.scope}`)}</span>
                <span className="usage-call-time">{formatClockTime(language, call.at)}</span>
              </td>
              <td>{call.agentId}</td>
              <td className="is-numeric">{tokens(call.inputTokens)}</td>
              <td className="is-numeric">{tokens(call.outputTokens)}</td>
              {withCache ? <td className="is-numeric">{cacheRate(call)}</td> : null}
              {withCost ? (
                <td className="is-numeric">
                  {call.cost === undefined ? '—' : formatValue(language, call.cost, 'usd')}
                </td>
              ) : null}
              <td>
                {call.scope === 'compaction' && call.tokensBefore !== undefined && call.tokensAfter !== undefined
                  ? t('usageReport.compacted', { before: tokens(call.tokensBefore), after: tokens(call.tokensAfter) })
                  : toolTally([call]) || '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One turn as a row that opens onto the context of its last request and its calls. */
function GroupRow({ group }: { group: UsageGroup }) {
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const [linkedId, setLinkedId] = useState<ContextUsageBreakdownId | null>(null);
  const detailId = useId();
  const bar = contextBar(group, t);
  return (
    <li className={cn('usage-turn', open && 'is-open')} data-testid="usage-turn">
      <PlainButton
        className="usage-turn-head"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        <Chevron open={open} />
        <span className="usage-turn-title">
          <span className="usage-turn-label">{group.label}</span>
          <span className="usage-turn-meta">
            {formatClockTime(language, group.startedAt)} ·{' '}
            {t('usageReport.turnSummary', {
              calls: group.calls.length,
              tokens: formatValue(language, group.inputTokens + group.outputTokens, 'tokens'),
            })}
          </span>
        </span>
        <span className="usage-turn-figures">
          {group.cost !== undefined ? <span>{formatValue(language, group.cost, 'usd')}</span> : null}
          {group.peakOccupancy !== null ? (
            <span>{t('usageReport.peak', { percent: percent(language, group.peakOccupancy) })}</span>
          ) : null}
        </span>
        {bar ? (
          <span className="usage-turn-bar">
            <ContextSegmentBar segments={bar.segments} total={bar.total} />
          </span>
        ) : null}
      </PlainButton>
      {open ? (
        <div id={detailId} className="usage-turn-detail">
          {bar ? (
            <section className="usage-turn-section">
              <h4 className="usage-turn-section-title">{t('usageReport.context')}</h4>
              <ContextSegmentBar
                segments={bar.segments}
                total={bar.total}
                linkedId={linkedId}
                onLinkedId={setLinkedId}
              />
              <ContextBreakdownLegend
                entries={bar.entries}
                linkedId={linkedId}
                barSegmentIds={bar.segments.map((segment) => segment.id)}
                onLinkedId={setLinkedId}
              />
            </section>
          ) : null}
          <section className="usage-turn-section">
            <h4 className="usage-turn-section-title">{t('usageReport.calls')}</h4>
            <CallTable calls={group.calls} />
          </section>
        </div>
      ) : null}
    </li>
  );
}

function sum(calls: readonly UsageCallView[], pick: (call: UsageCallView) => number | undefined): number | undefined {
  const values = calls.flatMap((call) => {
    const value = pick(call);
    return value === undefined ? [] : [value];
  });
  return values.length ? values.reduce((total, value) => total + value, 0) : undefined;
}

const turnGroup = (turn: UsageTurnView, label: string): UsageGroup => ({ key: turn.runKey, label, ...turn });

function backgroundGroup(calls: UsageCallView[], label: string): UsageGroup {
  const cost = sum(calls, (call) => call.cost);
  return {
    key: 'background',
    label,
    startedAt: Math.min(...calls.map((call) => call.at)),
    calls,
    inputTokens: sum(calls, (call) => call.inputTokens) ?? 0,
    outputTokens: sum(calls, (call) => call.outputTokens) ?? 0,
    ...(cost !== undefined ? { cost } : {}),
    peakOccupancy: null,
    breakdown: null,
    promptBudgetTokens: null,
  };
}

/**
 * The usage report's turns, oldest first, then the background tasks that belong to no turn. Each row reads its calls,
 * tokens, cost and fullest context at a glance, and opens onto the context of its last request by category and every
 * call it made, delegated or compacted.
 */
export function UsageTurnsBlock({ view }: { view: UsageTurnsView }) {
  const { t } = useI18n();
  const groups = [
    ...view.turns.map((turn, index) => turnGroup(turn, t('usageReport.turn', { index: index + 1 }))),
    ...(view.background.length ? [backgroundGroup(view.background, t('usageReport.background'))] : []),
  ];
  return (
    <ol className="usage-turns" aria-label={t('usageReport.stat.turns')}>
      {groups.map((group) => (
        <GroupRow key={group.key} group={group} />
      ))}
    </ol>
  );
}
