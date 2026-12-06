import { cn } from '../lib/cn';
import { useDynStyle } from '../lib/useDynStyle';
import { CONTEXT_BREAKDOWN_ORDER } from './contextBreakdownMeta';
import type { ReactNode } from 'react';
import type { ContextUsageBreakdownEntry, ContextUsageBreakdownId } from '@shared/types/session';
import './contextSegments.css';

/** One category of a request's context; a bar with no categories shows its occupied tokens as one unnamed segment. */
export interface ContextSegment {
  id?: ContextUsageBreakdownId;
  tokens: number;
  title?: string;
}

/** Tools listed by name only, loaded when the model asks for them: in the legend, but no part of what the request held. */
const OFF_BAR: ReadonlySet<ContextUsageBreakdownId> = new Set(['free', 'mcp_tools_deferred', 'builtin_tools_deferred']);

/** The categories a request's context bar shows, in the legend's order: what it held, without free space. */
export function breakdownSegments(
  entries: readonly ContextUsageBreakdownEntry[],
  title: (entry: ContextUsageBreakdownEntry) => string,
): Array<ContextSegment & { id: ContextUsageBreakdownId }> {
  return CONTEXT_BREAKDOWN_ORDER.flatMap((id) => {
    const entry = entries.find((candidate) => candidate.id === id);
    return entry && entry.tokens > 0 && !OFF_BAR.has(id) ? [{ id, tokens: entry.tokens, title: title(entry) }] : [];
  });
}

function Segment({
  segment,
  widthPercent,
  active,
  onActivate,
}: {
  segment: ContextSegment;
  widthPercent: number;
  active: boolean;
  onActivate?: (id: ContextUsageBreakdownId) => void;
}) {
  const dynStyle = useDynStyle({ '--context-segment-width': `${widthPercent}%` });
  const { id } = segment;
  return (
    <span
      className={cn('context-breakdown-bar-segment', active && 'is-active')}
      aria-hidden="true"
      data-segment={id}
      data-tooltip={segment.title}
      onPointerEnter={id && onActivate ? () => onActivate(id) : undefined}
      {...dynStyle}
    />
  );
}

/**
 * A request's context as one bar: each category its share of `total`, in the order given. Hovering a segment names it
 * to `onLinkedId`, so a legend beside the bar can light the same category; marks such as the compaction line are
 * children. Phrasing content, so a row that opens on click can hold it.
 */
export function ContextSegmentBar({
  segments,
  total,
  linkedId = null,
  onLinkedId,
  children,
}: {
  segments: readonly ContextSegment[];
  total: number;
  linkedId?: ContextUsageBreakdownId | null;
  onLinkedId?: (id: ContextUsageBreakdownId | null) => void;
  children?: ReactNode;
}) {
  return (
    <span
      className="context-breakdown-bar"
      aria-hidden="true"
      onPointerLeave={onLinkedId ? () => onLinkedId(null) : undefined}
    >
      {segments.map((segment) => (
        <Segment
          key={segment.id ?? 'occupied'}
          segment={segment}
          widthPercent={total > 0 ? Math.min(100, (segment.tokens / total) * 100) : 0}
          active={segment.id !== undefined && linkedId === segment.id}
          onActivate={onLinkedId}
        />
      ))}
      {children}
    </span>
  );
}
