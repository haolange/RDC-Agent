import { useEffect, useMemo, useRef, useState } from 'react';
import { ReadingInTab, useWorkspace } from '../../lib/workspace';
import { useI18n } from '../../i18n';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { PageStack } from '../../ui/PageStack';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { WorkbenchReadingLayoutContext } from '../../lib/WorkbenchReadingLayout';
import { ContextCompositionPage } from './ContextCompositionPage';
import { ContextOverviewPage, type ContextOverviewProps } from './ContextOverviewPage';
import { ContextTurnsPage } from './ContextTurnsPage';
import { useUsageReportData } from './useUsageReportData';
import { usageTab } from './contextPanelHost';
import type { ContextRequestRef } from '@shared/types/contextComposition';
import type { ContextCategoryId } from '@shared/types/session';

type Detail = { request: ContextRequestRef | null; focus: ContextCategoryId | null; origin: string };
type Page = { kind: 'overview'; key: string } | ({ kind: 'composition'; key: string } & Detail);
const root: Page = { kind: 'overview', key: 'overview' };

/** Where focus goes once the stack has changed: the new page's name after a push, the opening control after a pop. */
type FocusIntent = { to: 'title' } | { to: 'origin'; origin: string | null };

function focusOrigin(dialog: Element | null | undefined, origin: string | null): boolean {
  if (!dialog || origin === null) return false;
  const target = [...dialog.querySelectorAll<HTMLElement>('[data-context-origin]')].find(
    (element) => element.dataset.contextOrigin === origin && element.closest('[hidden], [inert]') === null,
  );
  target?.focus();
  return target !== undefined;
}

export interface ContextPanelProps extends ContextOverviewProps {
  open: boolean;
  onClose: () => void;
  detailsSaveError?: string;
}

function Expand({ expanded, toggle }: { expanded: boolean; toggle: () => void }) {
  const { t } = useI18n();
  return (
    <IconButton
      size="sm"
      label={t(expanded ? 'contextComposition.collapse' : 'contextComposition.expand')}
      data-tooltip={t(expanded ? 'contextComposition.collapse' : 'contextComposition.expand')}
      aria-pressed={expanded}
      onClick={toggle}
    >
      <Icon name={expanded ? 'collapse' : 'expand'} size={14} />
    </IconButton>
  );
}

export function ContextPanel({ open, onClose, detailsSaveError, ...overview }: ContextPanelProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const [detail, setDetail] = useState<Detail | null>(null);
  const stack = useMemo<Page[]>(
    () => (detail ? [root, { kind: 'composition', key: 'composition', ...detail }] : [root]),
    [detail],
  );
  const intent = useRef<FocusIntent | null>(null);
  const report = useUsageReportData(workspace?.sessionId ?? '', open && !!detail);
  function pop() {
    if (!detail) return;
    intent.current = { to: 'origin', origin: detail.origin };
    setDetail(null);
  }
  const titleRef = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const fallbackFocusRef = useMemo(() => liveFocusTarget('[data-testid="composer-usage-indicator"]'), []);

  useEffect(() => {
    const wanted = intent.current;
    intent.current = null;
    if (!wanted) return;
    const dialog = titleRef.current?.closest('[role="dialog"]');
    if (wanted.to === 'origin' && focusOrigin(dialog, wanted.origin)) return;
    titleRef.current?.focus({ preventScroll: true });
  }, [intent, stack]);

  function showDetail(focus: ContextCategoryId, origin: string) {
    intent.current = { to: 'title' };
    setDetail({ focus, origin, request: null });
  }
  const actions = workspace ? (
    <Button
      size="sm"
      variant="ghost"
      data-testid="context-panel-open-turns"
      onClick={() => {
        workspace.open(usageTab());
        onClose();
      }}
    >
      {t('contextComposition.openTurns')}
    </Button>
  ) : undefined;
  return (
    <ReadingSheet
      open={open}
      title={t(detail ? 'contextComposition.title' : 'contextBreakdown.title')}
      titleRef={titleRef}
      bodyRef={bodyRef}
      back={detail ? { label: t('contextComposition.back'), onClick: pop } : undefined}
      closeLabel={t('contextBreakdown.close')}
      onClose={onClose}
      onExited={() => {
        setDetail(null);
      }}
      onEscape={detail ? pop : onClose}
      fallbackFocusRef={fallbackFocusRef}
      className="context-breakdown context-panel"
      dataTestId="context-breakdown"
      animateHeight
      actions={actions}
      status={
        !detail && detailsSaveError !== undefined ? (
          <InlineError detail={detailsSaveError}>{t('contextBreakdown.detailsSaveFailed')}</InlineError>
        ) : undefined
      }
    >
      <PageStack
        stack={stack}
        scrollerRef={bodyRef}
        renderPage={(page) =>
          page.kind === 'overview' ? (
            <ContextOverviewPage {...overview} onOpenCategory={workspace ? showDetail : undefined} />
          ) : workspace ? (
            <ContextCompositionPage
              sessionId={workspace.sessionId}
              request={page.request}
              focus={page.focus}
              report={report}
              onRequestChange={(request) => setDetail({ origin: page.origin, focus: page.focus, request })}
            />
          ) : null
        }
      />
    </ReadingSheet>
  );
}

export function UsageTab({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useI18n();
  const report = useUsageReportData(sessionId, true);
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<Pick<Detail, 'focus' | 'request'> | null>(null);
  const [show, setShow] = useState(false);
  return (
    <>
      <ReadingSheet
        open
        title={t('usageReport.title')}
        closeLabel={t('contextBreakdown.close')}
        onClose={onClose}
        onEscape={expanded ? () => setExpanded(false) : onClose}
        size={expanded ? 'expanded' : 'reading'}
        className="context-breakdown context-panel"
        dataTestId="context-breakdown"
        actions={<Expand expanded={expanded} toggle={() => setExpanded((v) => !v)} />}
      >
        <ContextTurnsPage
          sessionId={sessionId}
          state={report}
          onOpenRequest={(request, focus) => {
            setDetail({ request, focus });
            setShow(true);
          }}
        />
      </ReadingSheet>
      <ReadingInTab.Provider value={false}>
        <WorkbenchReadingLayoutContext.Provider value={null}>
          <ReadingSheet
            open={show}
            onClose={() => setShow(false)}
            onExited={() => setDetail(null)}
            title={t('contextComposition.title')}
            closeLabel={t('contextBreakdown.close')}
            className="context-breakdown context-panel"
            dataTestId="context-request-detail"
          >
            {detail ? (
              <ContextCompositionPage
                sessionId={sessionId}
                request={detail.request}
                focus={detail.focus}
                report={report}
                onRequestChange={(request) => setDetail({ ...detail, request })}
              />
            ) : null}
          </ReadingSheet>
        </WorkbenchReadingLayoutContext.Provider>
      </ReadingInTab.Provider>
    </>
  );
}
