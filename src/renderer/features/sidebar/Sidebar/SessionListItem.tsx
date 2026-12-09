import React, { useRef } from 'react';
import { useI18n } from '../../../i18n';
import { useSessionRunning } from '../../../hooks/useSessionRunning';
import { PlainButton } from '../../../ui/PlainButton';
import { SidebarRowMenu } from './SidebarRowMenu';
import type { SidebarRowMenuController } from './types';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';

export interface SessionListItemProps {
  project: ProjectRecord;
  session: SessionRecord;
  isSessionRailActive: boolean;
  onActivate: (project: ProjectRecord, session: SessionRecord) => void;
  menu: SidebarRowMenuController;
}

export const SessionListItem: React.FC<SessionListItemProps> = ({
  project,
  session,
  isSessionRailActive,
  onActivate,
  menu,
}) => {
  const { t } = useI18n();
  const running = useSessionRunning(session.sessionId);
  const menuRef = useRef<HTMLButtonElement>(null);
  const menuOpen = menu.active?.kind === 'session' && menu.active.id === session.sessionId;
  const setMenuOpen = (open: boolean) => menu.setActive(open ? { kind: 'session', id: session.sessionId } : null);

  const openContextMenu = (event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setMenuOpen(true);
  };

  return (
    <div
      className={`session-item session-subitem ${isSessionRailActive ? 'is-selected' : ''}`}
      data-owns-context-menu=""
      onContextMenu={openContextMenu}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openContextMenu(event);
      }}
    >
      <div className="session-item-header">
        <PlainButton
          className="session-item-select"
          aria-current={isSessionRailActive ? 'true' : undefined}
          data-tooltip={session.title}
          onClick={() => void onActivate(project, session)}
        >
          {/* Rows carry no icon of their own; the gutter only marks a session with a reply in flight. */}
          <span className="session-item-gutter">
            {running ? (
              <span
                className="session-item-running"
                role="img"
                aria-label={t('sidebar.sessionRunning')}
                data-tooltip={t('sidebar.sessionRunning')}
              />
            ) : null}
          </span>
          <span className="session-item-title">{session.title}</span>
        </PlainButton>
        <SidebarRowMenu
          title={session.title}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          items={menu.sessionItems(session, menuRef)}
          triggerRef={menuRef}
        />
      </div>
    </div>
  );
};
