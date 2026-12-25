import { useId, useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { Reveal } from '../../ui/Reveal';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatClockTime } from '../../lib/formatTime';
import { formatValue } from '../../lib/valueFormat';
import { Button } from '../../ui/Button';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { CATEGORY_LABEL_KEYS } from './contextCategories';
import { ContextLegend } from './ContextLegend';
import { useContextAgentName, useToolLabel } from './contextPanelHost';
import { breakdownSegments, ContextSegmentBar } from './ContextSegmentBar';
import { toolTally } from './usageReportSurface';
import type { Translator } from '../../i18n/messages';
import type { ContextRequestRef } from '@shared/types/contextComposition';
import type { AppLanguage } from '@shared/types/settings';
import type { ContextCategoryId, ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import type { UsageCallView, UsageTurnView, UsageTurnsView } from '@shared/types/usageReport';
import './ContextTurnsPage.css';

/** Opens what one stored request carried, on the category given or with every category closed. */
export type OpenRequest = (request: ContextRequestRef, focus: ContextCategoryId | null, origin: string) => void;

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
    (entry) => `${t(CATEGORY_LABEL_KEYS[entry.id])} · ${formatTokenCount(entry.tokens)}`,
  );
  const held = segments.reduce((total, segment) => total + segment.tokens, 0);
  return { entries: group.breakdown, segments, total: group.promptBudgetTokens ?? held };
}

/** The row's calls, oldest first: who made each, what it cost, the tools it asked for and what a compaction freed. */
function CallTable({ group, onOpenRequest }: { group: UsageGroup; onOpenRequest: OpenRequest }) {
  const { t, language } = useI18n();
  const toolLabel = useToolLabel();
  const agentName = useContextAgentName();
  const { calls } = group;
  const withCache = calls.some((call) => call.cacheHitTokens !== undefined || call.cacheMissTokens !== undefined);
  const withCost = calls.some((call) => call.cost !== undefined);
  const tokens = (value: number | undefined) => (value === undefined ? '—' : formatValue(language, value, 'tokens'));
  const cacheRate = (call: UsageCallView) => {
    const seen = (call.cacheHitTokens ?? 0) + (call.cacheMissTokens ?? 0);
    return seen > 0 ? percent(language, (call.cacheHitTokens ?? 0) / seen) : '—';
  };
  return (
    <div className="presentation-table-scroll">
      <table className="presentation-table usage-call-table" aria-label={t('usageReport.calls')}>
        <thead>
          <tr>
            <th scope="col">{t('usageReport.column.kind')}</th>
            <th scope="col">{t('usageReport.column.agent')}</th>
            <th scope="col" className="is-numeric">
              {t('usageReport.column.input')}
            </th>
            <th scope="col" className="is-numeric">
              {t('usageReport.column.output')}
            </th>
            {withCache ? (
              <th scope="col" className="is-numeric">
                {t('usageReport.column.cacheHit')}
              </th>
            ) : null}
            {withCost ? (
              <th scope="col" className="is-numeric">
                {t('usageReport.column.cost')}
              </th>
            ) : null}
            <th scope="col">{t('usageReport.column.tools')}</th>
          </tr>
        </thead>
        <tbody>
          {calls.map((call, index) => {
            const { request } = call;
            const origin = `call:${group.key}:${index}`;
            const kind = (
              <>
                <span className="usage-call-kind">{t(`usageReport.scope.${call.scope}`)}</span>
                <span className="usage-call-time">{formatClockTime(language, call.at)}</span>
              </>
            );
            return (
              <tr
                key={`${call.at}:${index}`}
                className={cn(call.scope !== 'turn' && 'is-indirect', request && 'is-openable')}
              >
                <td>
                  {request ? (
                    <PlainButton
                      className="usage-call-open"
                      data-context-origin={origin}
                      aria-label={t('usageReport.openCall', { index: index + 1 })}
                      data-tooltip={t('usageReport.openCall', { index: index + 1 })}
                      onClick={() => onOpenRequest(request, null, origin)}
                    >
                      {kind}
                    </PlainButton>
                  ) : (
                    kind
                  )}
                </td>
                <td>{agentName(call.agentId) ?? '—'}</td>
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
                    : toolTally([call], toolLabel) || '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The request a turn's context bar shows: its last own call that stored one. */
const lastOwnRequest = (group: UsageGroup): ContextRequestRef | null =>
  group.calls.findLast((call) => call.scope === 'turn' && call.request !== null)?.request ?? null;

/** One turn as a row that opens onto the context of its last request and its calls. */
function GroupRow({ group, onOpenRequest }: { group: UsageGroup; onOpenRequest: OpenRequest }) {
  const { t, language } = useI18n();
  const [open, setOpen] = useWorkspaceValue<boolean>(`usage.turn.${group.key}`, false);
  const [linkedId, setLinkedId] = useState<ContextUsageBreakdownId | null>(null);
  const detailId = useId();
  const bar = contextBar(group, t);
  const request = lastOwnRequest(group);
  return (
    <li className={cn('usage-turn', open && 'is-open')} data-testid="usage-turn">
      <PlainButton
        className="usage-turn-head"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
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
        {bar ? (
          <span className="usage-turn-bar">
            <ContextSegmentBar segments={bar.segments} total={bar.total} />
          </span>
        ) : null}
        <span className="usage-turn-figures">
          {group.cost !== undefined ? <span>{formatValue(language, group.cost, 'usd')}</span> : null}
          {group.peakOccupancy !== null ? (
            <span>{t('usageReport.peak', { percent: percent(language, group.peakOccupancy) })}</span>
          ) : null}
        </span>
      </PlainButton>
      <Reveal open={open}>
        <div id={detailId} className="usage-turn-detail">
          {bar ? (
            <section className="usage-turn-section">
              <div className="usage-turn-section-head">
                <h4 className="usage-turn-section-title">{t('usageReport.context')}</h4>
                {request ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-context-origin={`turn:${group.key}:composition`}
                    onClick={() => onOpenRequest(request, null, `turn:${group.key}:composition`)}
                  >
                    {t('contextBreakdown.openComposition')}
                  </Button>
                ) : null}
              </div>
              <ContextSegmentBar
                segments={bar.segments}
                total={bar.total}
                linkedId={linkedId}
                onLinkedId={setLinkedId}
              />
              <ContextLegend
                entries={bar.entries}
                linkedId={linkedId}
                barSegmentIds={bar.segments.map((segment) => segment.id)}
                onLinkedId={setLinkedId}
                onOpen={request ? (id, origin) => onOpenRequest(request, id, origin) : undefined}
                originPrefix={`turn:${group.key}`}
              />
            </section>
          ) : null}
          {/* The table's own header names the calls: a title above it would be a line with one word on it. */}
          <CallTable group={group} onOpenRequest={onOpenRequest} />
        </div>
      </Reveal>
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
 * call it made, delegated or compacted; a call that stored its request opens what that request carried.
 */
export function UsageTurnsBlock({ view, onOpenRequest }: { view: UsageTurnsView; onOpenRequest: OpenRequest }) {
  const { t } = useI18n();
  const groups = [
    ...view.turns.map((turn, index) => turnGroup(turn, t('usageReport.turn', { index: index + 1 }))),
    ...(view.background.length ? [backgroundGroup(view.background, t('usageReport.background'))] : []),
  ];
  return (
    <ol className="usage-turns" aria-label={t('usageReport.stat.turns')}>
      {groups.map((group) => (
        <GroupRow key={group.key} group={group} onOpenRequest={onOpenRequest} />
      ))}
    </ol>
  );
}
