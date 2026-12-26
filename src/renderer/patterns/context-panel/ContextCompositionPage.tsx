import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { useI18n } from '../../i18n';
import { formatValue } from '../../lib/valueFormat';
import { Button } from '../../ui/Button';
import { DonutChart } from '../../ui/charts/DonutChart';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { useWorkspaceValue } from '../../hooks/useWorkspaceValue';
import { useWorkspace } from '../../lib/workspace';
import { useProjectStore } from '../../stores/projectStore';
import { CATEGORY_LABEL_KEYS, isOffWindow, OCCUPYING_CATEGORIES } from './contextCategories';
import { ContextExplorer } from './ContextExplorer';
import { useContextComposition } from './useContextComposition';
import { contextReportTab } from './contextPanelHost';
import type { ContextComposition, ContextNode } from '@shared/types/contextComposition';
import type { ContextCategoryId } from '@shared/types/session';
import './ContextCompositionPage.css';

interface ReportProps {
  sessionId: string;
  focus: ContextCategoryId | null;
}

function CompositionHero({
  composition,
  activeCategory,
  onActiveCategory,
}: {
  composition: ContextComposition;
  activeCategory: ContextCategoryId | null;
  onActiveCategory: (id: ContextCategoryId | null) => void;
}) {
  const { t, language } = useI18n();
  const project = useProjectStore((s) => s.currentProject?.name);
  const budget = composition.promptBudgetTokens;
  const share = budget ? Math.min(1, composition.occupiedTokens / budget) : null;
  const segments = composition.categories
    .filter((node) => !isOffWindow(node.category))
    .map((node) => ({
      id: node.category,
      value: node.tokens,
      title: `${t(CATEGORY_LABEL_KEYS[node.category])} · ${formatTokenCount(node.tokens)}`,
    }));
  const used = share === null ? formatTokenCount(composition.occupiedTokens) : formatValue(language, share, 'percent');
  const occupied = `${formatTokenCount(composition.occupiedTokens)}${budget ? ` / ${formatTokenCount(budget)}` : ''}`;
  return (
    <div className="context-composition-hero">
      <dl className="context-composition-facts">
        {project && (
          <div>
            <dt>{t('contextComposition.project')}</dt>
            <dd>{project}</dd>
          </div>
        )}
        <div>
          <dt>{t('contextComposition.budget')}</dt>
          <dd>{budget ? formatTokenCount(budget) : '—'}</dd>
        </div>
        <div>
          <dt>{t('contextComposition.occupied')}</dt>
          <dd>
            {composition.calibrated ? '' : '~'}
            {formatTokenCount(composition.occupiedTokens)}
          </dd>
        </div>
      </dl>
      <DonutChart
        className="context-composition-donut"
        segments={segments}
        total={budget ?? composition.occupiedTokens}
        label={t('contextComposition.ringLabel', { used, tokens: occupied })}
        activeId={activeCategory}
        onActiveChange={(id) => onActiveCategory(id as ContextCategoryId | null)}
        center={
          <>
            <span className="context-composition-used">{used}</span>
            <span className="context-composition-used-label">{t('contextComposition.used')}</span>
          </>
        }
      />
    </div>
  );
}

function expandableIds(nodes: readonly ContextNode[], ids = new Set<string>()) {
  for (const node of nodes) {
    if (node.children?.length || node.preview) ids.add(node.id);
    if (node.children) expandableIds(node.children, ids);
  }
  return ids;
}

function CompositionBody({ sessionId, composition, focus }: ReportProps & { composition: ContextComposition }) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const [saved, setSaved] = useWorkspaceValue<string>('context.groups', 'conversation');
  const [savedTurns, saveTurns] = useWorkspaceValue<string>('context.turns', '');
  const turns = useMemo(
    () =>
      composition.categories
        .find((node) => node.category === 'conversation')
        ?.children?.filter((row) => row.kind === 'turn') ?? [],
    [composition],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const open = new Set(saved.split(' ').filter(Boolean));
    if (focus) open.add(focus);
    turns.forEach((turn, i) => {
      if (savedTurns[i] === '1') open.add(turn.id);
    });
    return open;
  });
  const [activeCategory, setActiveCategory] = useState<ContextCategoryId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const hasOpenGroup = composition.categories.some((node) => expanded.has(node.id));

  // Only structural rows survive a new snapshot. Message previews belong to the exact request.
  useLayoutEffect(() => {
    const open = composition.categories.filter((node) => expanded.has(node.id)).map((node) => node.id);
    setSaved(open.join(' '));
    // One flag per turn, bounded by the workspace view string limit.
    saveTurns(
      turns
        .slice(0, 4096)
        .map((turn) => Number(expanded.has(turn.id)))
        .join(''),
    );
  }, [composition, expanded, turns, setSaved, saveTurns]);
  useLayoutEffect(() => {
    if (!focus) return;
    const row = rootRef.current?.querySelector<HTMLButtonElement>(`[data-node-id="${focus}"] > button`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
    workspace?.update(contextReportTab());
  }, [focus, workspace]);
  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (!next.delete(id)) next.add(id);
    setExpanded(next);
  };
  return (
    <div className="context-composition" ref={rootRef}>
      <CompositionHero composition={composition} activeCategory={activeCategory} onActiveCategory={setActiveCategory} />
      <div className="context-composition-toolbar">
        <h3 className="context-composition-heading">{t('contextComposition.items')}</h3>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setExpanded(hasOpenGroup ? new Set() : expandableIds(composition.categories))}
        >
          {t(hasOpenGroup ? 'contextComposition.collapseAll' : 'contextComposition.expandAll')}
        </Button>
      </div>
      <ContextExplorer
        composition={composition}
        sessionId={sessionId}
        expanded={expanded}
        onToggle={toggle}
        activeCategory={activeCategory}
        onActiveCategory={setActiveCategory}
      />
    </div>
  );
}

export function ContextCompositionPage({ sessionId, focus }: ReportProps) {
  const { t } = useI18n();
  const state = useContextComposition(sessionId);
  const snapshot = state.status === 'ready' ? state.composition : null;
  // Keep the ring and the tree in the overview's stable order, with the long conversation last in the window.
  const composition = useMemo(() => {
    if (!snapshot) return null;
    const order = [...OCCUPYING_CATEGORIES, 'deferred_tools'];
    return {
      ...snapshot,
      categories: [...snapshot.categories].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category)),
    };
  }, [snapshot]);
  if (state.status === 'loading')
    return (
      <span role="status" aria-label={t('contextComposition.loading')}>
        <Skeleton count={5} />
      </span>
    );
  if (state.status === 'failed') {
    return (
      <InlineError detail={state.detail}>
        {t(state.earlierFormat ? 'contextComposition.earlierFormat' : 'app.error.loadFailed')}
      </InlineError>
    );
  }
  if (!composition)
    return (
      <EmptyState variant="panel" visual={<Icon name="layers" size={20} />} title={t('contextComposition.empty')} />
    );
  return (
    <CompositionBody
      key={composition.request.requestId}
      sessionId={sessionId}
      composition={composition}
      focus={focus}
    />
  );
}
