import { useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '../../lib/workspace';
import { useI18n } from '../../i18n';
import { liveFocusTarget } from '../../lib/liveFocusTarget';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { InlineError } from '../../ui/InlineError';
import { PageStack } from '../../ui/PageStack';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { ContextCompositionPage } from './ContextCompositionPage';
import { ContextOverviewPage, type ContextOverviewProps } from './ContextOverviewPage';
import { ContextTurnsPage } from './ContextTurnsPage';
import { useUsageReportData } from './useUsageReportData';
import type { WorkspaceTab } from '@shared/types/sessionWorkspace';
import type { TranslationKey } from '../../i18n/messages';
import type { ContextRequestRef } from '@shared/types/contextComposition';
import type { ContextCategoryId } from '@shared/types/session';

/** A page over the overview names the control that opened it, so going back returns focus there. */
type PushedPage =
  | {
      kind: 'composition';
      sessionId: string;
      request: ContextRequestRef | null;
      focus: ContextCategoryId | null;
      origin: string | null;
    }
  | { kind: 'turns'; sessionId: string; origin: string | null };

type PanelPage = { kind: 'overview'; key: string } | (PushedPage & { key: string });

const ROOT: readonly PanelPage[] = [{ kind: 'overview', key: 'overview' }];

const TITLE_KEYS: Record<PanelPage['kind'], TranslationKey> = {
  overview: 'contextBreakdown.title',
  composition: 'contextComposition.title',
  turns: 'usageReport.title',
};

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

/**
 * The panel's pages. Switching sessions goes back to the overview; a new `turnsRequest` opens the turn-by-turn page
 * straight over it, as an answer's action asks.
 */
type StoredPages = Extract<WorkspaceTab, { kind: 'context' }>['pages'];
function toStored(stack: readonly PanelPage[]): StoredPages {
  return stack.map((page) => {
    if (page.kind === 'overview') return page;
    const { sessionId: _owner, ...rest } = page;
    return rest;
  });
}
function usePanelStack(sessionId: string | null, turnsRequest: number, initial?: StoredPages) {
  const [stack, setStack] = useState<readonly PanelPage[]>(() =>
    initial && sessionId ? initial.map((page) => (page.kind === 'overview' ? page : { ...page, sessionId })) : ROOT,
  );
  const [seen, setSeen] = useState({ sessionId, turnsRequest });
  if (seen.sessionId !== sessionId || seen.turnsRequest !== turnsRequest) {
    const turns = seen.turnsRequest !== turnsRequest && sessionId !== null;
    setSeen({ sessionId, turnsRequest });
    setStack(turns ? [...ROOT, { kind: 'turns', key: 'turns:1', sessionId, origin: null }] : ROOT);
  }
  const intent = useRef<FocusIntent | null>(null);
  return {
    stack,
    intent,
    push(page: PushedPage) {
      intent.current = { to: 'title' };
      setStack((current) => [...current, { ...page, key: `${page.kind}:${current.length}` }]);
    },
    pop() {
      const top = stack[stack.length - 1]!;
      if (top.kind === 'overview') return;
      intent.current = { to: 'origin', origin: top.origin };
      setStack(stack.slice(0, -1));
    },
    showRequest(request: ContextRequestRef) {
      setStack((current) =>
        current.map((page, index) =>
          index === current.length - 1 && page.kind === 'composition' ? { ...page, request } : page,
        ),
      );
    },
    reset() {
      intent.current = null;
      setStack(ROOT);
    },
  };
}

export interface ContextPanelProps extends ContextOverviewProps {
  initialPages?: StoredPages;
  open: boolean;
  onClose: () => void;
  /** The session whose requests the composition and turn-by-turn pages read; without one only the overview opens. */
  sessionId: string | null;
  detailsSaveError?: string;
  /** Changed to open the turn-by-turn page over the overview. */
  turnsRequest: number;
}

/**
 * The one context panel over the transcript: the overview of the window, the composition of a request, and the usage
 * turn by turn, as pages of one stack. A page slides in over the one that opened it and the back button before the
 * title plays it back; Escape leaves the expanded size first, then goes back a page, then closes.
 */
export function ContextPanel({
  open,
  onClose,
  sessionId,
  detailsSaveError,
  turnsRequest,
  initialPages,
  ...overview
}: ContextPanelProps) {
  const { t } = useI18n();
  const { stack, intent, push, pop, showRequest, reset } = usePanelStack(sessionId, turnsRequest, initialPages);
  const workspace = useWorkspace();
  const embedded = Boolean(initialPages);
  useEffect(() => {
    if (embedded) workspace?.update({ kind: 'context', pages: toStored(stack) });
  }, [stack, workspace, embedded]);
  const promote = (pages: StoredPages) => {
    workspace?.open({ kind: 'context', pages });
    onClose();
  };
  const [expanded, setExpanded] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const fallbackFocusRef = useMemo(() => liveFocusTarget('[data-testid="composer-usage-indicator"]'), []);
  const report = useUsageReportData(sessionId ?? '', open && sessionId !== null && stack.length > 1);
  const top = stack[stack.length - 1]!;
  const onOverview = top.kind === 'overview';
  if (onOverview && expanded) setExpanded(false);

  useEffect(() => {
    const wanted = intent.current;
    intent.current = null;
    if (!wanted) return;
    const dialog = titleRef.current?.closest('[role="dialog"],[role="region"]');
    if (wanted.to === 'origin' && focusOrigin(dialog, wanted.origin)) return;
    titleRef.current?.focus({ preventScroll: true });
  }, [intent, stack]);

  const openComposition = (focus: ContextCategoryId | null, origin: string) => {
    if (sessionId !== null) push({ kind: 'composition', sessionId, request: null, focus, origin });
  };
  const renderPage = (page: PanelPage) => {
    if (page.kind === 'overview') {
      return <ContextOverviewPage {...overview} onOpenCategory={sessionId !== null ? openComposition : undefined} />;
    }
    if (page.kind === 'composition') {
      return (
        <ContextCompositionPage
          sessionId={page.sessionId}
          request={page.request}
          focus={page.focus}
          report={report}
          onRequestChange={showRequest}
        />
      );
    }
    return (
      <ContextTurnsPage
        sessionId={page.sessionId}
        state={report}
        onOpenRequest={(request, focus, origin) =>
          push({ kind: 'composition', sessionId: page.sessionId, request, focus, origin })
        }
      />
    );
  };
  const hasTurns = stack.some((page) => page.kind === 'turns');
  const actions = onOverview ? (
    sessionId !== null ? (
      <Button
        size="sm"
        variant="ghost"
        data-context-origin="overview:composition"
        data-testid="context-panel-open-composition"
        onClick={() => openComposition(null, 'overview:composition')}
      >
        {t('contextBreakdown.openComposition')}
      </Button>
    ) : undefined
  ) : (
    <>
      {top.kind === 'composition' && !hasTurns ? (
        <Button
          size="sm"
          variant="ghost"
          data-context-origin="composition:turns"
          data-testid="context-panel-open-turns"
          onClick={() => push({ kind: 'turns', sessionId: top.sessionId, origin: 'composition:turns' })}
        >
          {t('contextComposition.openTurns')}
        </Button>
      ) : null}
      {workspace && !embedded ? (
        <IconButton
          size="sm"
          data-testid="context-panel-open-tab"
          label={t('chat.workspaceOpen')}
          data-tooltip={t('chat.workspaceOpen')}
          onClick={() => promote(toStored(stack))}
        >
          <Icon name="external" size={14} />
        </IconButton>
      ) : null}
      <IconButton
        size="sm"
        label={t(expanded ? 'contextComposition.collapse' : 'contextComposition.expand')}
        data-tooltip={t(expanded ? 'contextComposition.collapse' : 'contextComposition.expand')}
        aria-pressed={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <Icon name={expanded ? 'collapse' : 'expand'} size={14} />
      </IconButton>
    </>
  );
  return (
    <ReadingSheet
      open={open}
      title={t(TITLE_KEYS[top.kind])}
      titleRef={titleRef}
      bodyRef={bodyRef}
      back={onOverview ? undefined : { label: t('contextComposition.back'), onClick: pop }}
      closeLabel={t('contextBreakdown.close')}
      onClose={onClose}
      onExited={() => {
        reset();
        setExpanded(false);
      }}
      onEscape={expanded ? () => setExpanded(false) : onOverview ? onClose : pop}
      size={expanded ? 'expanded' : 'reading'}
      fallbackFocusRef={fallbackFocusRef}
      className="context-breakdown context-panel"
      dataTestId="context-breakdown"
      animateHeight
      actions={actions}
      status={
        onOverview && detailsSaveError !== undefined ? (
          <InlineError detail={detailsSaveError}>{t('contextBreakdown.detailsSaveFailed')}</InlineError>
        ) : undefined
      }
    >
      <PageStack stack={stack} renderPage={renderPage} scrollerRef={bodyRef} />
    </ReadingSheet>
  );
}
