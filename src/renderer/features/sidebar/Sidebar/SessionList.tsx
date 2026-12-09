import React from 'react';
import { useI18n } from '../../../i18n';
import { EmptyState } from '../../../ui/EmptyState';
import { PlainButton } from '../../../ui/PlainButton';
import { SessionListItem } from './SessionListItem';
import type { SidebarRowMenuController } from './types';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';

export interface SessionListProps {
  project: ProjectRecord;
  projectSessions: SessionRecord[];
  visibleSessions: SessionRecord[];
  hasOverflowSessions: boolean;
  showAllSessions: boolean;
  isSessionRailActive: (sessionId: string) => boolean;
  onActivate: (project: ProjectRecord, session: SessionRecord) => void;
  menu: SidebarRowMenuController;
  onToggleShowAll: (event: React.MouseEvent, projectId: string) => void;
}

export const SessionList: React.FC<SessionListProps> = ({
  project,
  projectSessions,
  visibleSessions,
  hasOverflowSessions,
  showAllSessions,
  isSessionRailActive,
  onActivate,
  menu,
  onToggleShowAll,
}) => {
  const { t } = useI18n();

  if (projectSessions.length === 0) {
    return <EmptyState className="session-list-empty" title={t('sidebar.noSessions')} />;
  }

  return (
    <div className="session-list nested-session-list">
      {visibleSessions.map((session) => (
        <SessionListItem
          key={session.sessionId}
          project={project}
          session={session}
          isSessionRailActive={isSessionRailActive(session.sessionId)}
          onActivate={onActivate}
          menu={menu}
        />
      ))}
      {hasOverflowSessions && (
        <PlainButton className="session-list-toggle" onClick={(event) => onToggleShowAll(event, project.projectId)}>
          {showAllSessions ? t('sidebar.showLess') : t('sidebar.showMore')}
        </PlainButton>
      )}
    </div>
  );
};
