import React, { useRef } from 'react';
import { Reveal } from '../../../ui/Reveal';
import { useI18n } from '../../../i18n';
import { Chevron } from '../../../ui/Chevron';
import { PlainButton } from '../../../ui/PlainButton';
import { getProjectOriginName } from './useProjectTree';
import { SessionList } from './SessionList';
import { SidebarRowMenu } from './SidebarRowMenu';
import type { SidebarRowMenuController } from './types';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';

export interface ProjectGroupProps {
  project: ProjectRecord;
  isCurrentProject: boolean;
  isProjectRailActive: boolean;
  isExpanded: boolean;
  projectSessions: SessionRecord[];
  showAllSessions: boolean;
  currentSessionId?: string;
  rightRailTarget: string;
  onProjectSelect: (project: ProjectRecord) => void;
  onToggleProjectExpanded: (project: ProjectRecord) => void;
  onSessionActivate: (project: ProjectRecord, session: SessionRecord) => void;
  menu: SidebarRowMenuController;
  onToggleShowAll: (event: React.MouseEvent, projectId: string) => void;
}

export const ProjectGroup: React.FC<ProjectGroupProps> = ({
  project,
  isCurrentProject,
  isProjectRailActive,
  isExpanded,
  projectSessions,
  showAllSessions,
  currentSessionId,
  rightRailTarget,
  onProjectSelect,
  onToggleProjectExpanded,
  onSessionActivate,
  menu,
  onToggleShowAll,
}) => {
  const { t } = useI18n();
  const menuRef = useRef<HTMLButtonElement>(null);
  const menuOpen = menu.active?.kind === 'project' && menu.active.id === project.projectId;

  // An optimistic project switch can precede the new session list. Never render
  // a former project's rows beneath the newly selected project.
  const scopedSessions = projectSessions.filter((session) => session.projectId === project.projectId);
  const hasOverflowSessions = scopedSessions.length > 5;
  const visibleSessions = hasOverflowSessions && !showAllSessions ? scopedSessions.slice(0, 5) : scopedSessions;
  const projectOriginName = getProjectOriginName(project);
  const shouldShowProjectOriginName = project.name.trim() !== projectOriginName.trim();

  return (
    <section
      className={`project-stack-item ${isCurrentProject ? 'is-current' : ''} ${isProjectRailActive ? 'is-selected' : ''} ${isExpanded ? 'is-expanded' : ''}`}
    >
      <div className={`session-item project-item ${isProjectRailActive ? 'is-selected' : ''}`}>
        <div className="session-item-header">
          <span className="project-item-leading">
            <PlainButton
              className={`project-item-chevron ${isExpanded ? 'is-expanded' : ''}`}
              data-tooltip={t('sidebar.toggleProjectSessions')}
              aria-label={t('sidebar.toggleProjectSessions')}
              aria-expanded={isExpanded}
              onClick={() => void onToggleProjectExpanded(project)}
            >
              <Chevron open={isExpanded} />
            </PlainButton>
            <PlainButton
              className="session-item-select project-item-select"
              data-tooltip={shouldShowProjectOriginName ? `${project.name} / ${projectOriginName}` : project.name}
              aria-current={isProjectRailActive ? 'true' : undefined}
              onClick={() => void onProjectSelect(project)}
            >
              <span className="project-item-title-wrap">
                <span className="project-item-title">{project.name}</span>
                {shouldShowProjectOriginName && <span className="project-item-origin-name">/ {projectOriginName}</span>}
              </span>
            </PlainButton>
          </span>
          <SidebarRowMenu
            title={project.name}
            open={menuOpen}
            onOpenChange={(open) => menu.setActive(open ? { kind: 'project', id: project.projectId } : null)}
            items={menu.projectItems(project, menuRef)}
            triggerRef={menuRef}
          />
        </div>
      </div>

      <Reveal open={isExpanded}>
        <div className="project-sessions-panel">
          <SessionList
            project={project}
            projectSessions={scopedSessions}
            visibleSessions={visibleSessions}
            hasOverflowSessions={hasOverflowSessions}
            showAllSessions={showAllSessions}
            isSessionRailActive={(sessionId) => rightRailTarget === 'session' && currentSessionId === sessionId}
            onActivate={onSessionActivate}
            menu={menu}
            onToggleShowAll={onToggleShowAll}
          />
        </div>
      </Reveal>
    </section>
  );
};
