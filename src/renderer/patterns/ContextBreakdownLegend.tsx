import React from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { cn } from '../lib/cn';
import { useI18n } from '../i18n';
import { CONTEXT_BREAKDOWN_GROUPS, COUNT_SUFFIX_KEYS, SEGMENT_LABEL_KEYS } from './contextBreakdownMeta';
import type { ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import './contextSegments.css';
import './ContextBreakdownLegend.css';

export const ContextBreakdownLegend: React.FC<{
  entries: ContextUsageBreakdownEntry[];
  unavailable?: boolean;
  estimatedFreeSpace?: boolean;
  linkedId: ContextUsageBreakdownId | null;
  barSegmentIds: readonly ContextUsageBreakdownId[];
  onLinkedId: (id: ContextUsageBreakdownId | null) => void;
}> = ({ entries, unavailable = false, estimatedFreeSpace = false, linkedId, barSegmentIds, onLinkedId }) => {
  const { t } = useI18n();

  const renderRow = (entry: ContextUsageBreakdownEntry, knownEmpty: boolean) => {
    const suffixKey = COUNT_SUFFIX_KEYS[entry.id];
    const suffix = suffixKey ? t(suffixKey) : '';
    const countLabel = !suffixKey
      ? null
      : unavailable
        ? '—'
        : entry.count !== undefined
          ? `${entry.count}${suffix}`
          : knownEmpty
            ? `0${suffix}`
            : '—';
    const isDeferred = entry.id === 'mcp_tools_deferred' || entry.id === 'builtin_tools_deferred';
    const isFree = entry.id === 'free';
    const isZero = !unavailable && !isFree && entry.tokens <= 0;
    const onBar = barSegmentIds.includes(entry.id);

    return (
      <li
        key={entry.id}
        className={cn(
          'context-breakdown-row',
          isFree && 'is-free',
          isDeferred && 'is-deferred',
          isZero && 'is-zero',
          onBar && linkedId === entry.id && 'is-active',
        )}
        onPointerEnter={() => onLinkedId(onBar ? entry.id : null)}
      >
        <span className="context-breakdown-swatch" data-segment={entry.id} aria-hidden="true" />
        <span className="context-breakdown-label">{t(SEGMENT_LABEL_KEYS[entry.id])}</span>
        {countLabel ? <span className="context-breakdown-count">{countLabel}</span> : null}
        <span className="context-breakdown-tokens">
          {unavailable ? '—' : `${isFree && estimatedFreeSpace ? '~' : ''}${formatTokenCount(entry.tokens)}`}
        </span>
      </li>
    );
  };

  return (
    <ul className="context-breakdown-legend" onPointerLeave={() => onLinkedId(null)}>
      {CONTEXT_BREAKDOWN_GROUPS.map((group) => {
        const groupEntries = group.ids.map((id) => {
          const found = entries.find((entry) => entry.id === id);
          return { entry: found ?? { id, tokens: 0 }, knownEmpty: found === undefined };
        });
        return (
          <React.Fragment key={group.id}>
            <li className="context-breakdown-group-header" onPointerEnter={() => onLinkedId(null)}>
              {t(group.labelKey)}
            </li>
            {groupEntries.map(({ entry, knownEmpty }) => renderRow(entry, knownEmpty))}
          </React.Fragment>
        );
      })}
    </ul>
  );
};
