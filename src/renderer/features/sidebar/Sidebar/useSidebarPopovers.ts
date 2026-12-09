import { useCallback, useState } from 'react';
import { getRenamePopoverPosition } from './renamePopoverPosition';
import type { ProjectRecord, SessionRecord } from '@shared/types/session';
import type { ProjectRenamePopoverState, SessionRenamePopoverState, SidebarRowMenuController } from './types';

export function useSidebarPopovers() {
  const [renamePopover, setRenamePopover] = useState<SessionRenamePopoverState | null>(null);
  const [activeMenu, setActiveMenu] = useState<SidebarRowMenuController['active']>(null);
  const [projectRenamePopover, setProjectRenamePopover] = useState<ProjectRenamePopoverState | null>(null);

  const closeRenamePopover = useCallback(() => setRenamePopover(null), []);
  const closeMenu = useCallback(() => setActiveMenu(null), []);
  const closeProjectRename = useCallback(() => setProjectRenamePopover(null), []);

  const openRenamePopover = useCallback((session: SessionRecord, anchor: HTMLButtonElement | null) => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const position = getRenamePopoverPosition(rect.left, rect.bottom);
    setRenamePopover({ session, x: position.x, y: position.y, titleDraft: session.title });
  }, []);

  const openProjectRename = useCallback((project: ProjectRecord, anchor: HTMLButtonElement | null) => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const position = getRenamePopoverPosition(rect.left, rect.bottom);
    setProjectRenamePopover({ project, x: position.x, y: position.y, titleDraft: project.name });
  }, []);

  return {
    renamePopover,
    projectRenamePopover,
    activeMenu,
    setActiveMenu,
    closeRenamePopover,
    closeMenu,
    closeProjectRename,
    openRenamePopover,
    openProjectRename,
    setRenamePopover,
    setProjectRenamePopover,
  };
}
