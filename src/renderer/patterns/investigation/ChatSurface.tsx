import { useContext, useMemo } from 'react';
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
export function ChatSurface({ sessionId, link }: { sessionId: string; link: string }) {
  const { t } = useI18n();
  const renderText = useContext(MarkdownNestedRenderer);
  const state = useChatSurface(sessionId, link);
  const surface = useMemo<PresentationSurface>(
    () => ({
      sessionId,
      mode: 'chat',
      renderText: renderText ?? undefined,
      renderBlock: renderInvestigationBlock,
      renderVerification,
      renderAction: (item: SurfaceActionItem) => <SurfaceActionButton sessionId={sessionId} item={item} />,
    }),
    [sessionId, renderText],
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
        </PresentationSurfaceContext.Provider>
      )}
    </section>
  );
}
