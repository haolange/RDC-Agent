import { useEffect, useMemo, useRef, useState } from 'react';
import { formatTokenCount } from '@shared/utils/tokens';
import { useI18n } from '../../i18n';
import { useModelDisplayLabel } from '../../hooks/useModelDisplayLabel';
import { cn } from '../../lib/cn';
import { formatValue } from '../../lib/valueFormat';
import { Button } from '../../ui/Button';
import { DonutChart } from '../../ui/charts/DonutChart';
import { Chevron } from '../../ui/Chevron';
import { EmptyState } from '../../ui/EmptyState';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { SurfaceActionButton } from '../investigation/SurfaceActionButton';
import { CATEGORY_LABEL_KEYS, isOffWindow } from './contextCategories';
import { ContextExplorer } from './ContextExplorer';
import { useContextAgentName } from './contextPanelHost';
import { compositionAnalysisPrompt, requestPositions, sameRequest } from './compositionRequests';
import { useContextComposition } from './useContextComposition';
import type { UsageReportState } from './useUsageReportData';
import type { ContextComposition, ContextRequestRef } from '@shared/types/contextComposition';
import type { ContextCategoryId } from '@shared/types/session';
import './ContextCompositionPage.css';

/** The request's place among the report's calls, its name, and its neighbours to step to. */
function useRequestNavigation(composition: ContextComposition, report: UsageReportState) {
  const { t } = useI18n();
  const positions = useMemo(
    () => (report.status === 'ready' && report.report ? requestPositions(report.report, t) : []),
    [report, t],
  );
  const index = positions.findIndex((position) => sameRequest(position.request, composition.request));
  return {
    label: index >= 0 ? positions[index]!.label : t('contextComposition.latestRequest'),
    previous: index > 0 ? positions[index - 1]!.request : null,
    next: index >= 0 && index < positions.length - 1 ? positions[index + 1]!.request : null,
  };
}

function CompositionHero({
  composition,
  report,
  pending,
  activeCategory,
  onActiveCategory,
  onRequestChange,
}: {
  composition: ContextComposition;
  report: UsageReportState;
  /** Another request is being read; stepping waits for it. */
  pending: boolean;
  activeCategory: ContextCategoryId | null;
  onActiveCategory: (id: ContextCategoryId | null) => void;
  onRequestChange: (request: ContextRequestRef) => void;
}) {
  const { t, language } = useI18n();
  const agentName = useContextAgentName();
  const modelName = useModelDisplayLabel(composition.providerId, composition.modelId);
  const navigation = useRequestNavigation(composition, report);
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
  const fullWindow =
    composition.contextWindowTokens !== null && budget !== null && composition.contextWindowTokens > budget
      ? composition.contextWindowTokens
      : null;
  return (
    <div className="context-composition-hero">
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
      <div className="context-composition-summary">
        <div className="context-composition-request">
          <span className="context-composition-request-label">{navigation.label}</span>
          <span className="context-composition-stepper">
            <IconButton
              size="sm"
              label={t('contextComposition.previous')}
              data-tooltip={t('contextComposition.previous')}
              disabled={pending || !navigation.previous}
              onClick={() => navigation.previous && onRequestChange(navigation.previous)}
            >
              <Chevron direction="left" size={14} />
            </IconButton>
            <IconButton
              size="sm"
              label={t('contextComposition.next')}
              data-tooltip={t('contextComposition.next')}
              disabled={pending || !navigation.next}
              onClick={() => navigation.next && onRequestChange(navigation.next)}
            >
              <Chevron size={14} />
            </IconButton>
          </span>
        </div>
        <dl className="context-composition-facts">
          <div>
            <dt>{t('contextComposition.agent')}</dt>
            <dd>{agentName(composition.agentId) ?? '—'}</dd>
          </div>
          <div>
            <dt>{t('contextComposition.model')}</dt>
            <dd>{modelName ?? '—'}</dd>
          </div>
          <div>
            <dt>{t('contextComposition.occupied')}</dt>
            <dd>{occupied}</dd>
          </div>
          {fullWindow !== null ? (
            <div>
              <dt>{t('contextBreakdown.fullWindow')}</dt>
              <dd>{formatTokenCount(fullWindow)}</dd>
            </div>
          ) : null}
          <div>
            <dt>{t('contextComposition.measure')}</dt>
            <dd
              tabIndex={0}
              data-tooltip={t(
                composition.calibrated ? 'contextComposition.calibratedNote' : 'contextComposition.estimatedNote',
              )}
            >
              {t(composition.calibrated ? 'contextComposition.calibrated' : 'contextComposition.estimated')}
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

function CompositionBody({
  sessionId,
  composition,
  pending,
  report,
  focus,
  onRequestChange,
}: {
  sessionId: string;
  composition: ContextComposition;
  pending: boolean;
  report: UsageReportState;
  focus: ContextCategoryId | null;
  onRequestChange: (request: ContextRequestRef) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(focus ? [focus] : []));
  const [activeCategory, setActiveCategory] = useState<ContextCategoryId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The category a person opened from the overview or a turn is brought into view once, as the page arrives.
  useEffect(() => {
    if (!focus) return;
    const row = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-node-id]') ?? [])].find(
      (element) => element.dataset.nodeId === focus,
    );
    row?.scrollIntoView({ block: 'nearest' });
  }, [focus]);
  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const prompt = useMemo(() => compositionAnalysisPrompt(composition, t), [composition, t]);
  return (
    <div className={cn('context-composition', pending && 'is-pending')} ref={rootRef} aria-busy={pending}>
      <CompositionHero
        composition={composition}
        report={report}
        pending={pending}
        activeCategory={activeCategory}
        onActiveCategory={setActiveCategory}
        onRequestChange={onRequestChange}
      />
      <div className="context-composition-toolbar">
        <h3 className="context-composition-heading">{t('contextComposition.items')}</h3>
        <span className="context-composition-actions">
          <Button size="sm" variant="ghost" disabled={expanded.size === 0} onClick={() => setExpanded(new Set())}>
            {t('contextComposition.collapseAll')}
          </Button>
          <SurfaceActionButton
            sessionId={sessionId}
            item={{ label: t('contextComposition.ask'), action: { type: 'ask', prompt } }}
          />
        </span>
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

/**
 * What one request carried, Cursor-report style: a ring of the categories over the prompt budget beside the request's
 * name, agent, model and how its figures were measured, then the tree of every item. Steps to the calls before and
 * after it in the turn-by-turn order; with no request it shows the session's latest own request and follows new ones.
 */
export function ContextCompositionPage({
  sessionId,
  request,
  focus,
  report,
  onRequestChange,
}: {
  sessionId: string;
  request: ContextRequestRef | null;
  focus: ContextCategoryId | null;
  report: UsageReportState;
  onRequestChange: (request: ContextRequestRef) => void;
}) {
  const { t } = useI18n();
  const state = useContextComposition(sessionId, request);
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
  if (!state.composition)
    return (
      <EmptyState variant="panel" visual={<Icon name="layers" size={20} />} title={t('contextComposition.empty')} />
    );
  return (
    <CompositionBody
      sessionId={sessionId}
      composition={state.composition}
      pending={state.pending}
      report={report}
      focus={focus}
      onRequestChange={onRequestChange}
    />
  );
}
