import React, { useCallback, useEffect, useState } from 'react';
import { useI18n } from '../../../i18n';
import { ConfirmationDialog } from '../../../ui/ConfirmationDialog';
import { FailureAlert } from '../../../patterns/FailureAlert';
import { useProjectStore } from '../../../stores/projectStore';
import { Icon } from '../../../ui/Icon';
import { Skeleton } from '../../../ui/Skeleton';
import { PlainButton } from '../../../ui/PlainButton';
import { ProjectGroup } from './ProjectGroup';
import { RenamePopover } from './RenamePopover';
import { useSidebarPopovers } from './useSidebarPopovers';
import { useProjectSelection } from './useProjectSelection';
import { useProjectTree } from './useProjectTree';
import { ProjectAddDialog } from './ProjectAddDialog';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';
import type { SidebarRowMenuController } from './types';
import './Sidebar.css';
import './sidebar-chrome.css';

interface SidebarProps {
  collapsed?: boolean;
}

type PendingRemoval = { kind: 'session'; session: SessionRecord } | { kind: 'project'; project: ProjectRecord };

export const Sidebar: React.FC<SidebarProps> = ({ collapsed = false }) => {
  const { t } = useI18n();
  const tree = useProjectTree();
  const popovers = useSidebarPopovers();
  const { closeMenu, closeRenamePopover, closeProjectRename } = popovers;
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const addProjectRequest = useProjectStore((state) => state.addProjectRequest);
  useEffect(() => {
    if (addProjectRequest > 0) setAddingProject(true);
  }, [addProjectRequest]);
  useEffect(() => {
    if (!collapsed) return;
    closeMenu();
    closeRenamePopover();
    closeProjectRename();
  }, [collapsed, closeMenu, closeRenamePopover, closeProjectRename]);
  const selection = useProjectSelection({
    ensureProjectExpanded: tree.ensureProjectExpanded,
    loadProjectSessionList: tree.loadProjectSessionList,
    pruneTreeForProjects: tree.pruneTreeForProjects,
    resetTree: tree.resetTree,
    onCloseProjectMenu: closeMenu,
    projectMenuOpen: popovers.activeMenu?.kind === 'project',
  });

  const menu: SidebarRowMenuController = {
    active: popovers.activeMenu,
    setActive: popovers.setActiveMenu,
    projectItems: (project, trigger) => [
      {
        id: 'project-explorer',
        label: t('sidebar.openInExplorer'),
        onSelect: () => void selection.handleOpenExplorer(project),
      },
      {
        id: 'project-rename',
        label: t('sidebar.renameProject'),
        onSelect: () => popovers.openProjectRename(project, trigger.current),
      },
      {
        id: 'project-create-session',
        testId: 'sidebar-project-new-session',
        label: t('sidebar.addSession'),
        disabled: selection.isBusy,
        onSelect: () => void selection.handleSessionCreate(project),
      },
      { id: 'project-remove-divider', label: '', type: 'separator' },
      {
        id: 'project-remove',
        label: t('sidebar.removeProject'),
        disabled: selection.isBusy,
        onSelect: () => setPendingRemoval({ kind: 'project', project }),
      },
    ],
    sessionItems: (session, trigger) => [
      {
        id: 'session-rename',
        label: t('sidebar.renameSession'),
        onSelect: () => popovers.openRenamePopover(session, trigger.current),
      },
      {
        id: 'session-remove',
        label: t('sidebar.removeSession'),
        disabled: selection.isBusy,
        onSelect: () => setPendingRemoval({ kind: 'session', session }),
      },
    ],
  };

  const confirmRemoval = useCallback(async () => {
    const target = pendingRemoval;
    if (!target) return;
    if (target.kind === 'session') {
      await selection.handleSessionRemove(target.session, popovers.closeRenamePopover);
    } else {
      await selection.handleRemoveProject(target.project);
    }
    setPendingRemoval(null);
  }, [pendingRemoval, popovers, selection]);

  return (
    <div className={`sidebar-content ${collapsed ? 'collapsed' : ''}`}>
      <div
        className="sidebar-scroll"
        data-testid="sidebar-scroll"
        ref={(node) => {
          node?.toggleAttribute('inert', collapsed);
        }}
      >
        <div className={`session-section ${collapsed ? 'is-hidden' : ''}`}>
          <div className="session-section-header">
            <h2 className="session-section-title">{t('sidebar.projects')}</h2>
            <PlainButton
              className="session-section-action"
              aria-label={t('sidebar.addProject')}
              data-tooltip={t('sidebar.addProject')}
              onClick={() => setAddingProject(true)}
              disabled={selection.isBusy}
            >
              <Icon name="plus" size={14} />
            </PlainButton>
          </div>

          {selection.isLoading ? (
            <div className="session-list project-list">
              <Skeleton shape="row" count={3} />
            </div>
          ) : selection.projects.length > 0 ? (
            <div className="project-stack">
              {selection.sidebarError && <FailureAlert className="sidebar-inline-error" {...selection.sidebarError} />}
              {selection.projects.map((project) => {
                const isCurrentProject = selection.currentProject?.projectId === project.projectId;
                const isProjectRailActive = isCurrentProject && selection.rightRailTarget === 'project';
                const isExpanded = tree.expandedProjectIds.includes(project.projectId);
                const projectSessions = isCurrentProject
                  ? selection.sessions
                  : (tree.projectSessionsByProject[project.projectId] ?? []);
                return (
                  <ProjectGroup
                    key={project.projectId}
                    project={project}
                    isCurrentProject={isCurrentProject}
                    isProjectRailActive={isProjectRailActive}
                    isExpanded={isExpanded}
                    projectSessions={projectSessions}
                    showAllSessions={tree.showAllSessionsByProject[project.projectId] ?? false}
                    currentSessionId={selection.currentSessionId ?? undefined}
                    rightRailTarget={selection.rightRailTarget}
                    onProjectSelect={selection.handleProjectSelect}
                    onToggleProjectExpanded={tree.toggleProjectExpanded}
                    onSessionActivate={(p, s) =>
                      void selection.handleSessionActivate(p, s, popovers.closeRenamePopover)
                    }
                    menu={menu}
                    onToggleShowAll={tree.toggleShowAllSessions}
                  />
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      {popovers.renamePopover && (
        <RenamePopover
          isBusy={selection.isBusy}
          target={{
            ...popovers.renamePopover,
            id: popovers.renamePopover.session.sessionId,
            title: t('sidebar.renameSessionTitle'),
          }}
          onDraftChange={(titleDraft) => popovers.setRenamePopover((current) => current && { ...current, titleDraft })}
          onClose={closeRenamePopover}
          onCommit={() => void selection.commitSessionRename(popovers.renamePopover, closeRenamePopover)}
        />
      )}
      {popovers.projectRenamePopover && (
        <RenamePopover
          isBusy={selection.isBusy}
          target={{
            ...popovers.projectRenamePopover,
            id: popovers.projectRenamePopover.project.projectId,
            title: t('sidebar.renameProjectTitle'),
          }}
          onDraftChange={(titleDraft) =>
            popovers.setProjectRenamePopover((current) => current && { ...current, titleDraft })
          }
          onClose={closeProjectRename}
          onCommit={() => void selection.handleProjectRenameSubmit(popovers.projectRenamePopover, closeProjectRename)}
        />
      )}

      {addingProject ? (
        <ProjectAddDialog onAdd={selection.handleAddProject} onClose={() => setAddingProject(false)} />
      ) : null}
      {pendingRemoval ? (
        <ConfirmationDialog
          title={pendingRemoval.kind === 'session' ? t('sidebar.removeSessionTitle') : t('sidebar.removeProjectTitle')}
          message={
            pendingRemoval.kind === 'session'
              ? t('sidebar.removeSessionConfirm', { title: pendingRemoval.session.title })
              : t('sidebar.removeProjectConfirm', { name: pendingRemoval.project.name })
          }
          confirmLabel={selection.isBusy ? t('dialog.deleting') : t('dialog.delete')}
          cancelLabel={t('dialog.cancel')}
          busy={selection.isBusy}
          onCancel={() => setPendingRemoval(null)}
          onConfirm={confirmRemoval}
        />
      ) : null}
    </div>
  );
};

export default Sidebar;
