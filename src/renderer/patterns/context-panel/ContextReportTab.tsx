import { useState } from 'react';
import { useSessionView } from '../../stores/sessionRecordStore';
import { useI18n } from '../../i18n';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ReadingSheet } from '../../ui/ReadingSheet';
import { ContextCompositionPage } from './ContextCompositionPage';
import type { WorkspaceActions } from '../../lib/workspace';
import type { WorkspaceTab } from '@shared/types/sessionWorkspace';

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

export function ContextReportTab({
  actions,
  tab,
}: {
  actions: WorkspaceActions;
  tab: Extract<WorkspaceTab, { kind: 'context' }>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const session = useSessionView(actions.sessionId);
  const destination = tab.pages.at(-1);
  return (
    <ReadingSheet
      open
      title={session?.title || t('contextComposition.title')}
      closeLabel={t('contextBreakdown.close')}
      onClose={actions.close}
      onEscape={expanded ? () => setExpanded(false) : actions.close}
      size={expanded ? 'expanded' : 'reading'}
      className="context-report"
      dataTestId="context-report"
      actions={<Expand expanded={expanded} toggle={() => setExpanded((v) => !v)} />}
    >
      <ContextCompositionPage
        sessionId={actions.sessionId}
        focus={destination?.kind === 'composition' ? destination.focus : null}
      />
    </ReadingSheet>
  );
}
