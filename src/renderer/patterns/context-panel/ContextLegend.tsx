import { formatTokenCount } from '@shared/utils/tokens';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { Chevron } from '../../ui/Chevron';
import { PlainButton } from '../../ui/PlainButton';
import { CATEGORY_COUNT_KEYS, CATEGORY_LABEL_KEYS, OCCUPYING_CATEGORIES } from './contextCategories';
import type { ContextCategoryId, ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import './contextCategories.css';
import './ContextLegend.css';

/** Every category in one list: what occupies the window, the free share, then the deferred tools set apart below. */
const LEGEND_ORDER: readonly ContextUsageBreakdownId[] = [...OCCUPYING_CATEGORIES, 'free', 'deferred_tools'];

interface LegendRowModel {
  entry: ContextUsageBreakdownEntry;
  /** The entry was missing from a breakdown that is known, so the category held nothing. */
  knownEmpty: boolean;
}

function LegendCells({
  entry,
  knownEmpty,
  unavailable,
  estimatedFreeSpace,
  openable,
}: LegendRowModel & { unavailable: boolean; estimatedFreeSpace: boolean; openable: boolean }) {
  const { t } = useI18n();
  const countKey = CATEGORY_COUNT_KEYS[entry.id];
  const count = unavailable ? undefined : (entry.count ?? (knownEmpty ? 0 : undefined));
  const tokens = unavailable
    ? '—'
    : `${entry.id === 'free' && estimatedFreeSpace ? '~' : ''}${formatTokenCount(entry.tokens)}`;
  return (
    <>
      <span className="context-breakdown-swatch" data-segment={entry.id} aria-hidden="true" />
      <span className="context-breakdown-label">{t(CATEGORY_LABEL_KEYS[entry.id])}</span>
      {countKey && count !== undefined ? (
        <span className="context-breakdown-count">{t(countKey, { count })}</span>
      ) : null}
      <span className="context-breakdown-tokens">{tokens}</span>
      <span className="context-breakdown-open" aria-hidden="true">
        {openable ? <Chevron size={12} /> : null}
      </span>
    </>
  );
}

/**
 * A request's context by category as one flat list beside its bar. Hovering a row lights the bar's segment and back;
 * with `onOpen`, each category that held something opens its items, and the list says so with a chevron.
 */
export function ContextLegend({
  entries,
  unavailable = false,
  estimatedFreeSpace = false,
  linkedId,
  barSegmentIds,
  onLinkedId,
  onOpen,
  originPrefix = 'legend',
}: {
  entries: readonly ContextUsageBreakdownEntry[];
  unavailable?: boolean;
  estimatedFreeSpace?: boolean;
  linkedId: ContextUsageBreakdownId | null;
  barSegmentIds: readonly ContextUsageBreakdownId[];
  onLinkedId: (id: ContextUsageBreakdownId | null) => void;
  /** Opens a category's items; `origin` names the row, so focus can return to it. */
  onOpen?: (id: ContextCategoryId, origin: string) => void;
  originPrefix?: string;
}) {
  const rows: LegendRowModel[] = LEGEND_ORDER.map((id) => {
    const found = entries.find((entry) => entry.id === id);
    return { entry: found ?? { id, tokens: 0 }, knownEmpty: found === undefined };
  });
  return (
    <ul className="context-breakdown-legend" onPointerLeave={() => onLinkedId(null)}>
      {rows.map(({ entry, knownEmpty }) => {
        const { id } = entry;
        const onBar = barSegmentIds.includes(id);
        const openable = Boolean(onOpen) && !unavailable && id !== 'free' && entry.tokens > 0;
        const className = cn(
          'context-breakdown-row',
          id === 'free' && 'is-free',
          id === 'deferred_tools' && 'is-deferred',
          !unavailable && id !== 'free' && entry.tokens <= 0 && 'is-zero',
          onBar && linkedId === id && 'is-active',
        );
        const cells = (
          <LegendCells
            entry={entry}
            knownEmpty={knownEmpty}
            unavailable={unavailable}
            estimatedFreeSpace={estimatedFreeSpace}
            openable={openable}
          />
        );
        const origin = `${originPrefix}:${id}`;
        return (
          <li
            key={id}
            className={cn('context-breakdown-item', id === 'deferred_tools' && 'is-separated')}
            onPointerEnter={() => onLinkedId(onBar ? id : null)}
          >
            {openable && onOpen ? (
              <PlainButton className={className} data-context-origin={origin} onClick={() => onOpen(id, origin)}>
                {cells}
              </PlainButton>
            ) : (
              <div className={className}>{cells}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
