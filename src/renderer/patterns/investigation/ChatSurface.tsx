import { useContext, useMemo } from 'react';
import { useWorkspace, ReadingInTab } from '../../lib/workspace';
import { IconButton } from '../../ui/IconButton';
import { Icon } from '../../ui/Icon';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { InlineError } from '../../ui/InlineError';
import { Skeleton } from '../../ui/Skeleton';
import { MarkdownNestedRenderer } from '../Markdown/markdownRecordLink';
import {
  PresentationSurfaceContext,
  type PresentationSurface,
  type SurfaceActionItem,
} from '../presentation/presentationSurface';
import { SurfaceRenderer } from '../presentation/SurfaceRenderer';
import { renderInvestigationBlock, renderVerification } from './investigationSurfaceParts';
import { SurfaceActionButton } from './SurfaceActionButton';
import { useChatSurface } from './useChatSurface';
import './chat-surface.css';

/**
 * An interface the answer composed with `present_ui`, standing where its link stands alone in a paragraph: main
 * resolves every binding against the session as it is now, and a component that no longer binds stands unreadable on
 * its own. Its prose is drawn by the answer's own Markdown, so links in it stay chips.
 */
export function ChatSurface({ sessionId, link, pageTitle }: { sessionId: string; link: string; pageTitle?: string }) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const embedded = useContext(ReadingInTab);
  const renderText = useContext(MarkdownNestedRenderer);
  const state = useChatSurface(sessionId, link);
  const surface = useMemo<PresentationSurface>(
    () => ({
      sessionId,
      identity: link,
      pageTitle,
      mode: 'live',
      renderText: renderText ?? undefined,
      renderBlock: renderInvestigationBlock,
      renderVerification,
      renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} />,
    }),
    [sessionId, renderText, link, pageTitle],
  );
  if (state.status === 'failed')
    return (
      <InlineError className="chat-surface-error" detail={state.detail}>
        {t(state.changed ? 'presentation.surfaceChanged' : 'presentation.surfaceUnreadable')}
      </InlineError>
    );
  return (
    <section
      className={cn('chat-surface', state.status === 'ready' && state.entering && 'is-entering')}
      aria-label={t('presentation.surface')}
      aria-busy={state.status === 'loading'}
      data-testid="chat-surface"
    >
      {state.status === 'loading' ? (
        <Skeleton shape="block" />
      ) : (
        <PresentationSurfaceContext.Provider value={surface}>
          <SurfaceRenderer view={state.surface} />
          {workspace && !embedded && workspace.sessionId === sessionId ? (
            <IconButton
              className="chat-surface-open"
              label={t('chat.workspaceOpen')}
              data-tooltip={t('chat.workspaceOpen')}
              size="sm"
              onClick={() => {
                const title = Object.values(state.surface.nodes).flatMap((node) =>
                  'title' in node && typeof node.title === 'string' && node.title.trim() ? [node.title.trim()] : [],
                )[0];
                workspace.open({ kind: 'surface', link, title });
              }}
            >
              <Icon name="external" size={16} />
            </IconButton>
          ) : null}
        </PresentationSurfaceContext.Provider>
      )}
    </section>
  );
}
